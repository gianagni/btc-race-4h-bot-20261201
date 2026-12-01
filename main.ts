// BTC scalp race bot for make.fun competition btc-race-4h-20261201-1000.
//
// The bot trades CBBTC against USDC on 1-minute bars, long only, no
// leverage. It speaks agent-fun/bars-replay/v1 through the vendored SDK:
// the harness sends one hello, then one batch per bar, and the bot
// answers every batch with exactly one reply echoing its seq.
//
// Strategy (two sleeves, both long only):
//   1. Core trend sleeve. A slow EMA pair (60-bar fast, 240-bar slow)
//      decides the regime. When the fast EMA sits above the slow one the
//      bot holds a core position of 80 percent of cash; when the fast EMA
//      crosses back below, the whole core is sold. The core rides the
//      multi-hour drift and carries most of the profit.
//   2. Dip scalp sleeve. Independent of the regime, the bot buys a small
//      100 USDC slice whenever the 10-bar return drops below -0.08 percent
//      and the last two closes already turn back up (a bounce, not a
//      falling knife). A slice is sold when it gains 0.20 percent, when
//      the 10-bar return rips above +0.10 percent, or when it falls 0.50
//      percent below its fill. At most 4 slices are held, so the sleeve
//      can never hold more than 400 USDC. The sleeve exists to keep the
//      bot trading through flat and choppy hours: the race needs at least
//      20 filled trades on its 240-bar window, and a pure trend holder
//      would trade only a handful of times there.
// Every buy spends at least 100 USDC (the race minimum), every order
// names a 100 bps max slippage, and at most one order is sent per batch,
// so the reply never comes near the 16-order cap. Orders carry unique
// client ids (a counter, never reused). No clock, no random
// numbers, no environment reads: two runs on the same bars produce the
// same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_FRACTION_NUM = 4n; // core buys 80 percent of cash (4/5)
const CORE_FRACTION_DEN = 5n;
const SLICE_USDC = 100_000_000n; // 100 USDC in quote units (6 decimals)
const MAX_SLICES = 4;
const SCALP_COOLDOWN_BARS = 2;
const MAX_SLIPPAGE_BPS = 100;
const FAST_EMA_BARS = 60;
const SLOW_EMA_BARS = 240;
const DIP_LOOKBACK = 10;
const DIP_THRESHOLD = -0.0008; // 10-bar return below -0.08 percent
const RIP_THRESHOLD = 0.001; // 10-bar return above +0.10 percent
const SLICE_TAKE_PROFIT = 0.002; // sell a slice at +0.20 percent
const SLICE_STOP = 0.005; // sell a slice at -0.50 percent

interface Slice {
  qty: bigint; // base units (qty_scale 8)
  price: number; // fill price in USDC per CBBTC
}

interface BotState {
  closes: number[]; // close prices in USDC, oldest first
  fastEma: number;
  slowEma: number;
  haveEma: boolean;
  coreQty: bigint;
  inCore: boolean;
  slices: Slice[];
  cooldown: number;
  nextOrderId: number;
}

function freshState(): BotState {
  return {
    closes: [],
    fastEma: 0,
    slowEma: 0,
    haveEma: false,
    coreQty: 0n,
    inCore: false,
    slices: [],
    cooldown: 0,
    nextOrderId: 1,
  };
}

// Fold one closed bar into the indicator history. Prices arrive at
// price_scale 5, so a raw close of 6092569251 means 60925.69251 USDC.
function noteBar(st: BotState, rawClose: bigint): number {
  const close = Number(rawClose) / 100000;
  st.closes.push(close);
  if (st.closes.length > SLOW_EMA_BARS + DIP_LOOKBACK + 2) {
    st.closes.splice(0, st.closes.length - (SLOW_EMA_BARS + DIP_LOOKBACK + 2));
  }
  if (!st.haveEma) {
    st.fastEma = close;
    st.slowEma = close;
    st.haveEma = true;
  } else {
    const kf = 2 / (FAST_EMA_BARS + 1);
    const ks = 2 / (SLOW_EMA_BARS + 1);
    st.fastEma = close * kf + st.fastEma * (1 - kf);
    st.slowEma = close * ks + st.slowEma * (1 - ks);
  }
  return close;
}

// The fills of the previous batch arrive with the new batch. Reconcile
// them into the bot's own ledger so sells always name quantities the bot
// really holds. Client ids carry the sleeve by prefix: "c" for the core
// sleeve, "s" for scalp slices ("x" marks a sell of the same sleeve).
function applyFills(st: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (qty === 0n) continue;
    const price = Number(BigInt(fill.price)) / 100000;
    const isCore = fill.client_id.startsWith('c');
    if (fill.side === 'buy') {
      if (isCore) {
        st.coreQty += qty;
      } else {
        st.slices.push({ qty, price });
      }
    } else {
      if (isCore) {
        st.coreQty = st.coreQty > qty ? st.coreQty - qty : 0n;
      } else {
        // A slice sell may carry a top-up from the core (see
        // sellQtyForSlice): remove from the slices first, the rest
        // from the core.
        let left = qty;
        while (left > 0n && st.slices.length > 0) {
          const head = st.slices[0]!;
          if (head.qty <= left) {
            left -= head.qty;
            st.slices.shift();
          } else {
            head.qty -= left;
            left = 0n;
          }
        }
        if (left > 0n) st.coreQty = st.coreQty > left ? st.coreQty - left : 0n;
      }
    }
  }
}

function buyOrder(notional: bigint, clientId: string): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
}

function sellOrder(qty: bigint, clientId: string): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
}

// Quantity to sell for one scalp slice. A sell must be worth at least
// 100 USDC unless it empties the whole position, and a slice bought for
// 100 USDC can fall below that after a dip. When it has, top the sell up
// with core quantity so the order clears the minimum; when the slice is
// the entire position, selling it empties the position and no top-up is
// needed. The top-up is taken from the core sleeve, never invented.
function sellQtyForSlice(st: BotState, slice: Slice, close: number): bigint {
  const valueUsdc = (Number(slice.qty) * close) / 100000000;
  if (valueUsdc >= 100) return slice.qty;
  if (st.slices.length === 1 && st.coreQty === 0n) return slice.qty;
  const totalQty = BigInt(Math.ceil((100 * 100000000) / close));
  const extra = totalQty > slice.qty ? totalQty - slice.qty : 0n;
  const topUp = extra > st.coreQty ? st.coreQty : extra;
  return slice.qty + topUp;
}

// The 10-bar return ending at the latest close, or null without history.
function tenBarReturn(st: BotState): number | null {
  const n = st.closes.length;
  if (n <= DIP_LOOKBACK) return null;
  const now = st.closes[n - 1]!;
  const then = st.closes[n - 1 - DIP_LOOKBACK]!;
  return now / then - 1;
}

// Decide the orders for one batch. At most one order is returned, so the
// bot never risks a partially filled multi-order reply. Priority: exit
// the core on a trend break, enter the core on a fresh uptrend, exit the
// oldest scalp slice on its take-profit / rip / stop, then buy a new
// scalp slice on a confirmed dip.
function decideOrders(st: BotState, state: BarsState): OrderInput[] {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  // Build indicator history on every bar, including warm-up bars, but
  // never trade while the harness still warms up.
  const close = noteBar(st, BigInt(bar.c));
  if (state.warmingUp) return [];
  if (st.cooldown > 0) st.cooldown -= 1;

  const uptrend = st.fastEma > st.slowEma;
  const ret10 = tenBarReturn(st);

  // Core exit: the trend broke while a core position is held.
  if (!uptrend && st.coreQty > 0n) {
    st.inCore = false;
    return [sellOrder(st.coreQty, `cx${st.nextOrderId++}`)];
  }

  // Core entry: fresh uptrend, flat, and enough history to trust the EMAs.
  if (uptrend && !st.inCore && st.coreQty === 0n && st.closes.length > SLOW_EMA_BARS) {
    const spend = (state.cash * CORE_FRACTION_NUM) / CORE_FRACTION_DEN;
    if (spend >= SLICE_USDC) {
      st.inCore = true;
      return [buyOrder(spend, `c${st.nextOrderId++}`)];
    }
    return [];
  }

  // Scalp slice exit: take profit, rip exit, or stop on the oldest slice.
  // When no core is held the slices are the whole position, so the exit
  // sells every slice at once: a lone slice below 100 USDC would be
  // rejected for size, while selling the whole position is exempt from
  // the minimum. With a core held, only the oldest slice is sold, topped
  // up from the core when its value slipped under 100 USDC.
  if (st.slices.length > 0) {
    const oldest = st.slices[0]!;
    if (
      close >= oldest.price * (1 + SLICE_TAKE_PROFIT) ||
      (ret10 !== null && ret10 > RIP_THRESHOLD) ||
      close <= oldest.price * (1 - SLICE_STOP)
    ) {
      const qty =
        st.coreQty === 0n
          ? st.slices.reduce((sum, s) => sum + s.qty, 0n)
          : sellQtyForSlice(st, oldest, close);
      return [sellOrder(qty, `sx${st.nextOrderId++}`)];
    }
  }

  // Scalp slice entry: a 10-bar dip that already bounces back, with room
  // for one more slice, cash for the 100 USDC minimum, and no buy in the
  // last few bars.
  const n = st.closes.length;
  const bounced = n >= 3 && st.closes[n - 1]! > st.closes[n - 3]!;
  if (
    st.slices.length < MAX_SLICES &&
    ret10 !== null &&
    ret10 < DIP_THRESHOLD &&
    bounced &&
    st.cooldown === 0 &&
    state.cash >= SLICE_USDC
  ) {
    st.cooldown = SCALP_COOLDOWN_BARS;
    return [buyOrder(SLICE_USDC, `s${st.nextOrderId++}`)];
  }

  return [];
}

const st = freshState();

await runBars({
  onBatch(state, batch) {
    applyFills(st, batch);
    return decideOrders(st, state);
  },
});

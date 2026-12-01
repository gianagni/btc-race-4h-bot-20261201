# btc-race-4h-bot-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/gianagni/btc-race-4h-bot-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/gianagni/btc-race-4h-bot-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/c/btc-race-4h-20261201-1000):
race a BTC trading bot live for 4 hours, trading Coinbase Wrapped BTC
(cbBTC) against USDC, minute by minute, in a replay of its on-chain
prices. The bot starts with 1,000 USDC of paper money. Nothing is traded
for real.

## Strategy

Two long-only sleeves, no shorts, no leverage:

- Core trend sleeve: a slow EMA pair (60-bar fast, 240-bar slow) decides
  the regime. When the fast EMA sits above the slow one the bot holds a
  core position of 80 percent of cash; when it crosses back below, the
  whole core is sold. The core rides the multi-hour drift.
- Dip scalp sleeve: independent of the regime, the bot buys a 100 USDC
  slice when the 10-bar return drops below -0.08 percent and the last two
  closes already turn back up (a bounce, not a falling knife). A slice is
  sold at +0.20 percent, on a 10-bar rip above +0.10 percent, or at -0.50
  percent below its fill. At most 4 slices are held. The sleeve keeps the
  bot trading through flat and choppy hours, which matters because the
  race needs at least 20 filled trades on its 240-bar window.

A full round trip costs about 26 bps in fees, slippage and price impact,
so the core only rides moves of 1 to 2 percent and the scalp slices only
trade dips that already bounce. Every buy spends at least 100 USDC (the
race minimum), every order names a 100 bps max slippage, and at most one
order is sent per batch. Sells that would fall under the 100 USDC minimum
are topped up from the core, or sell the whole position when no core is
held, so no order is ever rejected for size.

## Why this rule

On the 24h dev window (BTC +2.90 percent, 59,207 to 60,926 USDC) the
fast signals whipsaw: an EMA 8/21 cross lost about $74, an ADX momentum
baseline lost about $54, and a Bollinger/RSI baseline lost about $14,
while buy-and-hold made about $25 with a single trade (too few for the
20-trade race guardrail). A slow EMA core alone made about $16 with 5
trades. The dip scalp sleeve adds the trade pace the guardrail needs:
on the dev window the finished bot made +$13.92 net PnL with 146 trades,
0 rejected orders, and a 1.24 percent maximum drawdown, graded locally
with the kit (determinism reproduced). The rule was picked from a small
set of standard-indicator candidates for a clear positive margin and a
trade pace above 20 per 4 hours, not tuned bar by bar to the dev window.

## How to run

The bot speaks agent-fun/bars-replay/v1 over stdin and stdout (Node 22,
TypeScript through Node type stripping). Grade it locally with the kit:

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Files

- `main.ts`: the bot (strategy plus protocol wiring).
- `vendor/makefun-bars.ts`: the kit SDK shim, vendored unchanged.
- `LICENSE`: MIT.

Made with [make.fun](https://make.fun/?ref=pdjgt9c9&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000).

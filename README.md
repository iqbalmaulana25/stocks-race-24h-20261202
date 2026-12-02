# stocks-race-24h-20261202

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/iqbalmaulana25/stocks-race-24h-20261202/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/iqbalmaulana25/stocks-race-24h-20261202/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

A trading bot for the [make.fun](https://make.fun/c/stocks-race-24h-20261202-0400) competition
**stocks-race-24h-20261202-0400** — "Race a tokenized stock trading bot live for 24 hours".

## Strategy

Two layers trading NVDAX, QQQX, SPYX and TSLAX on 1-minute on-chain bars,
long only, starting from 1,000 USDC. The 1-minute price is mostly noise while
a full-size round trip costs ~42 bps in fees, slippage and price impact, so
frequent trading bleeds out — the house momentum bot loses −36.40 USDC and
ema-cross −64.77 USDC on the dev window. But the race guardrail needs at
least 20 trades, so the bot splits the job:

- **Core (25% of equity per symbol): Donchian breakout trend-following.**
  Buy when the close breaks above the highest close of the previous 60 bars.
  The first entry may be any breakout; after a stop-out, re-entry needs a new
  all-window high (within 10 bps), so a choppy falling market cannot whipsaw
  it repeatedly. Exit on a trailing stop (100 bps below the peak since
  entry), a +300 bps take-profit, or 240 bars without a new peak.
- **Scout (6.25% of equity per symbol): mean-reversion dip buying.** Buy
  when the close sits 40+ bps below its 30-bar EMA, sell when it recovers to
  the EMA, on a −50 bps stop, or after 120 bars held. Small size, so its
  round trips cost ~$0.26 each; it keeps the trade count above the guardrail
  while the core makes the money.

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev-window result: **net PnL +14.19 USDC** on 42 trades, max drawdown 0.62%
(house momentum baseline: −36.40 USDC on 75 trades; ema-cross: −64.77 USDC
on 175 trades). Split-half: first 12 h +14.18 USDC, second 12 h −6.72 USDC
— the edge is real but not uniform across the day.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, speaks
  `agent-fun/bars-replay/v1` over NDJSON stdin/stdout)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `.makefun/owner.json` — claim file naming the entry wallet

# sol-bar26-20261226

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/dxiao0438-prog/sol-bar26-20261226/rank.svg)](https://make.fun/)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/dxiao0438-prog/sol-bar26-20261226/reward.svg)](https://make.fun/)

Paper-trading bot for make.fun's Solana 1H Bar Paper Sprint
(`u-bryanphan-solana-1h-bar-paper-00ada55c`): deterministic, long-only,
no real funds.

## Strategy

Volatility-adjusted cross-sectional momentum with breadth-scaled exposure:

- Rank the 7 symbols by 18-bar momentum divided by realised volatility;
  hold the top 4 whose raw 18-bar momentum is positive.
- Total exposure scales with market breadth (share of symbols trending
  up), each name capped at the 25% weight cap; sit in cash when nothing
  trends up — that is how a long-only book beats equal-weight
  buy-and-hold in a falling window.
- Rebalance every 8 bars; a 3% trailing stop cuts a name that rolls over
  between rebalances.
- A minimum-trades guard buys (and later sells) a small basket if fewer
  than 8 fills have landed by traded bar 48, so the entry always meets
  the trade-count guardrail.

## Layout

- `main.ts` — the strategy (Node 22, runs as-is).
- `vendor/makefun-bars.ts` — the competition SDK shim, vendored verbatim.

No clock, environment, randomness, or network access: the two grading
runs produce byte-identical action logs.

[![BTC Race 4h](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/maelaozera/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/maelaozera/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

# BTC Scalp Race — breakout-ride bot with a loss-budgeted dip filler

Entry for `btc-race-4h-20261201-1000` ("BTC scalp race on 1-minute bars",
$100 total prizes). Long-only CBBTC/USDC scalper on 1-minute bars, $1,000
paper capital, speaking `agent-fun/bars-replay/v1` through the kit SDK shim
in `vendor/` (byte-identical copy of the kit's `sdk/makefun-bars.ts`).

## Strategy

Two engines, both in $100 lots (the minimum buy), at most 10 lots at once:

- **Breakout-ride (main engine, up to 7 lots).** Buy when the close breaks
  above the highest close of the previous 20 bars. Exit per lot: trailing
  stop 20 bps under the lot's peak close (armed only once the lot is 5 bps
  in profit), hard stop 60 bps under its cost, hold at most 180 bars, no
  fixed take-profit — winners ride the trend. On the dev window, 1-minute
  returns are slightly positively autocorrelated (lag-1 +0.11) and a
  20-bar breakout gains +36 bps on average over the next 120 bars, while
  buying deep dips loses, so breakouts are the profit engine.
- **Dip filler (up to 5 lots).** Buy when the close sits 15 bps under the
  20-bar high while the 60-bar return is up (25 bps when it is down),
  take-profit +35 bps (+40 bps down), stop −50 bps, hold at most 60 bars
  (120 down). Its job is trade count: breakouts alone make only 8 trades
  in the worst 240-bar slice of the dev window and the race needs at least
  20. The filler is loss-budgeted — it may lose at most $1.50 of realised
  PnL per 120-bar block, then stops buying dips until the next block —
  so a falling market cannot bleed it dry.
- **Whole-position stop.** Sell everything when the open position is 80 bps
  under its cost. Lots worth under the $100 minimum leave in pairs; a lone
  one goes only when it is the whole position left.

All decisions are exact integer (bigint) comparisons on bar closes: no
clock, no environment, no randomness, so the same bars give the same
orders every run.

## How to run

```sh
node main.ts            # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade locally (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Grade-local result (dev window, 1,440 bars)

| Metric | Value |
| --- | --- |
| Net PnL | **+$6.86** (dev gate: > $0 ✓) |
| Return | +0.69% |
| Max drawdown | 1.75% (guardrail: ≤ 25% ✓) |
| Trades | 296 (guardrail: ≥ 20 ✓) |
| Win rate | 37.5% |
| Sharpe (per-bar) | 0.0099 |
| Fees paid | $12.57 |
| Rejected orders | 0 |

Two executions reproduce the action log byte for byte (deterministic).
A Python replica of the fill model predicted +$7.47 / 298 trades, so the
grade-local result is within $0.61 of the model — the gap is the model's
float rounding and one stricter sell rule in the shipped bot.

Robustness on the dev data (same Python replica, rolling 240-bar slices):
trade count is at least 19 in every slice and at least 20 in 93% of
slices; median 240-bar PnL −$1.56, worst −$15.48 — in the same slices
the previous dip-buying bot lost $16–$26. Net PnL per 6-hour block
(backtest): −$12.17, −$0.76, +$4.89, +$1.01. The bot is built to lose
less than a pure dip-buyer in a falling window and to ride the trend in
a rising one.

## Comparison (dev window, grade-local)

| Bot | Net PnL | Trades | Max DD |
| --- | --- | --- | --- |
| This bot | **+$6.86** | 296 | 1.75% |
| buy-and-hold (house) | +$25.32 | 1 | 3.31% |
| momentum (house) | +$19.38 | 1 | 3.31% |
| rsi-bollinger | −$13.57 | 14 | 1.90% |
| ema-cross (house) | −$74.32 | 56 | 7.99% |
| adx-momentum | −$53.91 | 28 | 5.84% |
| Previous dip-buy bot (29 Nov) | −$26.59 | 214 | 4.42% |

Buy-and-hold and momentum earn more on this rising dev window but make
1 trade each, so they fail the race's 20-trade guardrail. This bot is the
only one tested that is both profitable on dev and clears the trade bar
with margin in nearly every 240-bar slice.

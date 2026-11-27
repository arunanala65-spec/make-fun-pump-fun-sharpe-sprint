# Pump.fun Sharpe Sprint — Cleanest Returns

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/arunanala65-spec/make-fun-pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/arunanala65-spec/make-fun-pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A Sharpe-first paper-trading bot for the make.fun pump.fun replay (`agent-fun/replay/v2`).
Entries are ranked by hourly Sharpe ratio over a 6-hour forward window, so this bot trades
for clean, repeatable small gains instead of moonshots.

Referral: https://make.fun/r/ce51ph37

## Strategy

- **Strict entry filters** on each curve's own trade tape: young but not brand-new curves
  (2–60 slots after creation), creator bought 0.2–2 SOL and has not sold, at least 5
  distinct buyers, sells under half of buys, 1–40 SOL of real reserves, price at most 4×
  the create price, and non-negative recent net flow.
- **Small uniform stakes**: 0.05 SOL per mint, one entry per mint, max 5 open positions
  (the harness cap). Uniform sizing keeps per-trade variance low — what Sharpe rewards.
- **Fast, tight exits**: take profit at +12%, stop loss at −4%, trailing stop armed at +6%
  with a 4% pullback, 100-slot time stop, immediate exit if the creator sells.
- **Drawdown brake**: stake halves after a 2% equity dip and new entries stop after 4%,
  keeping realised drawdown far below the competition's 50% bar.
- **Guardrails**: every round trip is ≥ 0.01 SOL (stake is 5× that) across many distinct
  mints (43 on the dev window, bar is 20).
- **Deterministic**: no clock, no randomness, no environment reads — two executions
  produce byte-identical action logs, as the harness requires.

On the kit's dev window (local replay via `tools/sim.ts`) the bot finished near breakeven
(−0.009 SOL on 10 SOL capital) with 0.40% max drawdown, versus −0.138 SOL for the house
sniper pilot and −9.384 SOL for the house momentum pilot on the same window. The final
score comes from a fresh 6-hour window recorded after entries close.

## Run it

The grader runs the bot as `node /bot/main.ts` (Node 22, no install step). Locally:

```sh
# backtest on the kit's dev window (needs the unpacked competition kit)
node tools/sim.ts --kit <kit-dir>
node tools/sim.ts --kit <kit-dir> --params '{"tpBps":1500,"slBps":450}'

# grade exactly like the server (from inside the unpacked kit)
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver docker --bundle <transcripts.tar.gz>
```

Layout: `main.ts` is the entrypoint, `strategy.ts` holds the strategy, `vendor/` is the
kit's SDK shim vendored byte for byte, and `tools/sim.ts` is a local replay port used only
for offline tuning (the grader runs `main.ts` only).

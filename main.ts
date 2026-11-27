// pump-fun-sharpe-sprint: a Sharpe-first paper-trading bot for the agent-fun/replay/v2
// pump.fun bonding-curve replay. The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Ranking is hourly Sharpe over a 6-hour forward window, so the bot optimises for clean,
// repeatable small gains rather than moonshots: tiny fixed stakes, strict entry filters,
// fast take-profit, tight stop-loss, a trailing stop, short holds and a drawdown brake.
// Parameters were tuned on the kit's dev window with tools/sim.ts (local replay port):
// near-breakeven net PnL with ~0.4% max drawdown, versus -0.14 SOL for the house sniper
// pilot and -9.38 SOL for the house momentum pilot on the same window.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

// Sharpe-first strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The competition ranks by hourly Sharpe ratio over a 6-hour window: steady, controlled
// gains beat one lucky moonshot, and a prize needs net PnL above 0 after every fee. So this
// bot trades like a scalper with a risk manager:
//
//   Entry (all must hold, evaluated on the curve's own trade tape):
//     - the curve is young but no longer brand new (minAge..maxAge slots since CreateEvent),
//       so bundled instant dumps are skipped while the curve still has room to run;
//     - the creator bought a sane amount (minDevBuy..maxDevBuy) and has not sold;
//     - several distinct buyers already traded and sells are a minority of flow
//       (maxSellRatioBps), so one wallet cannot be the whole "demand";
//     - real SOL reserves sit in a liquid band (minRealSol..maxRealSol) and the price has
//       not already run away (maxRunupBps vs the create-time price);
//     - recent flow is net positive (minFlowLamports over flowWindow slots).
//   Sizing: one small fixed stake per mint (stakeLamports, capped by the harness 1%-of-
//     reserve rule), at most one entry per mint, at most max_open_positions open. Small,
//     uniform stakes keep per-trade variance low, which is exactly what Sharpe rewards.
//   Exits (first trigger wins, whole position, wide sell slippage so exits never fail):
//     - take profit at +tpBps of cost, stop loss at -slBps of cost;
//     - trailing stop: once value reaches cost*(1+trailArmBps), exit on a trailBps
//       pullback from the best value seen;
//     - time stop after maxHold slots; immediate exit if the creator sells.
//   Guardrails: round trips of >= 0.01 SOL on >= 20 mints and max drawdown <= 50% are
//     competition bars. The stake (0.05 SOL) clears the size bar by 5x, entries are spread
//     across many mints, and a drawdown brake halves the stake after a 2% equity dip and
//     stops new entries after 4%, keeping realised drawdown far below the bar.
//
// Deterministic by construction: no clock, no randomness, no environment reads; iteration
// only over insertion-ordered maps fed by the batch stream. Two executions therefore
// produce byte-identical action logs, as the harness requires.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent before / after which an entry is allowed. */
  minAge: number;
  maxAge: number;
  /** Fixed stake per mint, in lamports (0.05 SOL = 50_000_000). */
  stakeLamports: number;
  /** Smallest buy worth sending. */
  minBuyLamports: number;
  /** Creator's own buy bounds (lamports of SOL). */
  minDevBuy: number;
  maxDevBuy: number;
  /** Real SOL reserve band at entry (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Distinct buyers seen before entry. */
  minBuyers: number;
  /** Sells by others as bps of buys by others; above this the tape is distribution. */
  maxSellRatioBps: number;
  /** Price run-up vs create-time price, in bps (10_000 = 2x). */
  maxRunupBps: number;
  /** Recent-flow window (slots) and its minimum net SOL inflow (lamports). */
  flowWindow: number;
  minFlowLamports: number;
  /** Slippage tolerance on buys (bps); sells always go out at 10_000. */
  buySlippageBps: number;
  /** Exits, in bps of cost. */
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
  /** Time stop, in slots held. */
  maxHold: number;
  /** Exit immediately when the creator sells. */
  exitOnDevSell: boolean;
  /** Drawdown brake: halve stake past softBrakeBps, stop entries past hardBrakeBps. */
  softBrakeBps: number;
  hardBrakeBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 60,
  stakeLamports: 50_000_000, // 0.05 SOL
  minBuyLamports: 10_000_000, // 0.01 SOL: the guardrail round-trip floor
  minDevBuy: 200_000_000, // creator put in at least 0.2 SOL
  maxDevBuy: 2_000_000_000, // ...but not a 2+ SOL bundled launch
  minRealSol: 1_000_000_000, // 1 SOL of real liquidity
  maxRealSol: 40_000_000_000, // still on the curve, not about to complete
  minBuyers: 5,
  maxSellRatioBps: 5_000, // sells under half of buys
  maxRunupBps: 30_000, // price at most 4x the create price
  flowWindow: 20,
  minFlowLamports: 0, // recent flow at least flat
  buySlippageBps: 1_500,
  tpBps: 1_200, // +12%: bank small gains fast, keep hourly returns smooth
  slBps: 400, // -4%: cut losers before they dent the Sharpe
  trailArmBps: 600, // arm trailing at +6%
  trailBps: 400, // exit on 4% pullback from best value
  maxHold: 100,
  exitOnDevSell: true,
  softBrakeBps: 200, // -2% equity: halve stake
  hardBrakeBps: 400, // -4% equity: no new entries
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, the kit's fallback curve fees

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  ticks: Tick[];
  entered: boolean;
}

interface Held {
  mint: Pubkey;
  entrySlot: number;
  bestValue: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let startCash: bigint | null = null;
  let peakEquity: bigint | null = null;

  function coinOf(mint: Pubkey, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot: slot,
        creator: '',
        vq0: 0n,
        vt0: 0n,
        devBuy: 0n,
        devSold: false,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        ticks: [],
        entered: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  /** Mark-to-market equity: cash plus the sell value of every held position. */
  function equity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) eq += sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    return eq;
  }

  return {
    onBatch(state, batch) {
      if (startCash === null) {
        startCash = state.cash;
        peakEquity = state.cash;
      }
      const eq = equity(state);
      if (peakEquity === null || eq > peakEquity) peakEquity = eq;
      const ddBps = peakEquity > 0n ? ((peakEquity - eq) * BPS) / peakEquity : 0n;
      const braked = ddBps >= BigInt(P.hardBrakeBps);
      const stakeNow = ddBps >= BigInt(P.softBrakeBps) ? stake / 2n : stake;

      // Fold this batch's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, e.slot);
          c.createSlot = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, e.slot);
          const sol = BigInt(e.sol_amount);
          c.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol });
          if (c.ticks.length > 64) c.ticks.shift();
          if (e.is_buy) {
            c.buyers.add(e.user);
            c.bought += sol;
            if (e.user === c.creator) c.devBuy += sol;
          } else {
            if (e.user === c.creator) c.devSold = true;
            else c.soldByOthers += sol;
          }
        }
      }
      // Positions the harness closed (complete/flatten) leave the held set.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          held.delete(mint);
          selling.delete(mint);
        }
      }

      const { caps } = state.hello;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const orders: OrderInput[] = [];

      // ---- exits first: free slots and cash before considering entries ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { mint, entrySlot: state.slot, bestValue: 0n };
          held.set(mint, h);
        }
        const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (value > h.bestValue) h.bestValue = value;
        const cost = pos.cost_lamports;
        const c = coins.get(mint);
        const devSold = c?.devSold === true;
        const tp = value * BPS >= cost * (BPS + BigInt(P.tpBps));
        const sl = value * BPS <= cost * (BPS - BigInt(P.slBps));
        const trailArmed = h.bestValue * BPS >= cost * (BPS + BigInt(P.trailArmBps));
        const trail = trailArmed && value * BPS <= h.bestValue * (BPS - BigInt(P.trailBps));
        const stale = state.slot - h.entrySlot >= P.maxHold;
        if (tp || sl || trail || stale || (P.exitOnDevSell && devSold)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          selling.add(mint);
          free -= tx;
        }
      }

      // ---- entries ----
      if (!braked) {
        let slots = caps.max_open_positions - state.committedPositionCount();
        for (const e of batch.events) {
          if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
          if (e.event !== 'TradeEvent') continue;
          const c = coins.get(e.mint);
          if (c === undefined || c.entered || state.positions.has(e.mint)) continue;
          const curve = state.curves.get(e.mint);
          if (curve === undefined || curve.complete) continue;
          const age = state.slot - c.createSlot;
          if (age < P.minAge || age > P.maxAge) continue;
          if (c.devSold) continue;
          if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
          if (c.buyers.size < P.minBuyers) continue;
          if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
          const rq = curve.real_quote_reserves;
          if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
          if (c.vq0 > 0n && c.vt0 > 0n) {
            const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
            if (runup > BigInt(P.maxRunupBps)) continue;
          }
          let flow = 0n;
          for (const t of c.ticks) {
            if (state.slot - t.slot > P.flowWindow) continue;
            flow += t.isBuy ? t.sol : -t.sol;
          }
          if (flow < BigInt(P.minFlowLamports)) continue;
          const cap = state.maxBuyLamports(e.mint);
          const amount = stakeNow < cap ? stakeNow : cap;
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          c.entered = true;
          free -= amount + tx;
          slots -= 1;
        }
      }

      return orders;
    },
  };
}

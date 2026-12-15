// Deep-Reserve Resumption: a deterministic paper-trading bot for the pump.fun 6h replay.
//
// Angle: most fresh curves either die in their first burst or keep climbing without a pause.
// This bot only pays for a *resumption* -- a curve that built a real reserve, went quiet for a
// while without collapsing, and then attracts a fresh crowd of distinct buyers again. The first
// ticket is a probe; size is earned afterwards, with adds funded by the position already being
// in profit and by buyer breadth staying wide. Exits are mechanical: a hard stop, a trailing
// give-back limit once the trade has paid, staged profit-taking, and a time stop so a dead
// position frees its slot for the next resumption (only five slots exist).
//
// Deterministic: no clock, no randomness, no network. All state derives from the batch stream.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates (a resumption, not a first burst) ----
const MIN_REAL_SOL = 15; // curve must already hold real SOL (also makes the 1% size cap usable)
const MIN_TRADES = 10;
const MIN_AGE_SLOTS = 0; // let the launch burst finish before judging
const MAX_AGE_SLOTS = 90_000; // stale curves rarely resume; skip them
const QUIET_SLOTS = 250; // a lull of at least this many slots must have happened
const CROWD_WINDOW = 700; // slots over which fresh buyer breadth is counted
const MIN_FRESH_BUYERS = 7;
const MIN_NET_FLOW_SOL = 0.6; // net buy flow inside the crowd window
const MAX_DRAWDOWN_FROM_PEAK = 0.55; // price may not have collapsed during the quiet spell

// ---- sizing ----
const PROBE_SOL = 0.08;
const ADD_SOL = 0.25;
const MAX_POSITION_COST_SOL = 1.0;
const MAX_TOTAL_COST_SOL = 8.5;
const ADD_MIN_GAIN = 0.06; // adds only into a position already up this much
const ADD_COOLDOWN_SLOTS = 60;

// ---- exits ----
const STOP_LOSS = -0.18;
const TRAIL_ARM_GAIN = 0.45; // trailing give-back applies after this gain
const TRAIL_GIVEBACK = 0.34; // sell all if value falls this far below its peak mark
const TP1_GAIN = 0.42; // harvest a little later: dev grading showed +40% exits clipped runners
const TP1_FRACTION = 0.4;
const TP2_GAIN = 2.2;
const TP2_FRACTION = 0.45;
const TIME_STOP_SLOTS = 9_000;
const TIME_STOP_MIN_GAIN = 0.12;
const FLOW_EXIT_NET_SOL = -1.0; // heavy net selling in the crowd window while in profit

// ---- guardrail pacing: >=20 mints round-tripped, drawdown <= 50% ----
const TARGET_MINTS = 26;
const LOOSE_AFTER_SLOTS = 12_000; // if behind on mint count, accept weaker resumptions

interface MintState {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  peakPrice: number;
  lastPrice: number;
  realSol: number;
  creator: string;
  creatorSold: boolean;
  quietSeen: boolean;
  // rolling crowd window: [slot, user, signedSol]
  flow: Array<[number, string, number]>;
  entries: number;
}

interface PositionState {
  entrySlot: number;
  peakValueSol: number;
  tp1Done: boolean;
  tp2Done: boolean;
  lastAddSlot: number;
  adds: number;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const tradedMints = new Set<string>();
let firstBatchSlot = -1;
let peakEquitySol = 10;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per raw token unit
}

/** Approximate SOL a full sell would return against the current virtual curve. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const t = Number(tokens);
  return (Number(vq) * t) / (Number(vt) + t) / SOL;
}

function pruneFlow(m: MintState, slot: number): void {
  const cutoff = slot - CROWD_WINDOW;
  let i = 0;
  while (i < m.flow.length && m.flow[i][0] < cutoff) i += 1;
  if (i > 0) m.flow.splice(0, i);
}

function crowdStats(m: MintState): { buyers: number; netSol: number } {
  const buyers = new Set<string>();
  let net = 0;
  for (const [, user, signed] of m.flow) {
    net += signed;
    if (signed > 0) buyers.add(user);
  }
  return { buyers: buyers.size, netSol: net };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // ---- fold events into per-mint state ----
    for (const e of batch.events) {
      let m = mints.get(e.mint);
      if (m === undefined) {
        m = {
          firstSlot: slot,
          lastTradeSlot: slot,
          trades: 0,
          peakPrice: 0,
          lastPrice: 0,
          realSol: 0,
          creator: '',
          creatorSold: false,
          quietSeen: false,
          flow: [],
          entries: 0,
        };
        mints.set(e.mint, m);
      }
      if (e.event === 'CreateEvent') {
        m.creator = e.creator;
        m.firstSlot = e.slot;
        m.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (e.slot - m.lastTradeSlot >= QUIET_SLOTS && m.trades >= MIN_TRADES) m.quietSeen = true;
        m.lastTradeSlot = e.slot;
        m.trades += 1;
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        m.flow.push([e.slot, e.user, e.is_buy ? sol : -sol]);
        if (!e.is_buy && m.creator !== '' && e.user === m.creator) m.creatorSold = true;
        m.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          m.lastPrice = p;
          if (p > m.peakPrice) m.peakPrice = p;
        }
      }
    }
    for (const m of mints.values()) pruneFlow(m, slot);

    // ---- fills: remember which mints we have round-tripped / hold ----
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    // ---- equity / drawdown guard ----
    let equitySol = Number(state.cash) / SOL;
    let totalCostSol = 0;
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      totalCostSol += Number(hold.cost_lamports) / SOL;
      if (curve !== undefined) {
        equitySol += sellValueSol(hold.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    const riskScale = drawdown > 0.32 ? 0.4 : drawdown > 0.2 ? 0.7 : 1;

    // ---- exits and adds on held positions ----
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    for (const [mint, hold] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let pos = positions.get(mint);
      if (pos === undefined) {
        pos = { entrySlot: slot, peakValueSol: 0, tp1Done: false, tp2Done: false, lastAddSlot: slot, adds: 0 };
        positions.set(mint, pos);
      }
      const costSol = Number(hold.cost_lamports) / SOL;
      const valueSol = sellValueSol(hold.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (valueSol > pos.peakValueSol) pos.peakValueSol = valueSol;
      const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
      const m = mints.get(mint);
      const crowd = m !== undefined ? crowdStats(m) : { buyers: 0, netSol: 0 };
      const heldSlots = slot - pos.entrySlot;

      const sellAll = (why: string) => {
        orders.push({
          side: 'sell',
          mint,
          token_amount: hold.token_amount,
          max_slippage_bps: 2500,
          client_id: `x-${why}-${slot}-${orders.length}`,
        });
        positions.delete(mint);
      };
      const sellFraction = (fraction: number, why: string) => {
        const amount = (hold.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
        if (amount <= 0n) return;
        orders.push({
          side: 'sell',
          mint,
          token_amount: amount,
          max_slippage_bps: 2500,
          client_id: `x-${why}-${slot}-${orders.length}`,
        });
      };

      if (pendingMints.has(mint)) continue;
      if (gain <= STOP_LOSS) { sellAll('stop'); continue; }
      if (gain >= TRAIL_ARM_GAIN && pos.peakValueSol > 0 && valueSol < pos.peakValueSol * (1 - TRAIL_GIVEBACK)) {
        sellAll('trail'); continue;
      }
      if (gain > 0.15 && crowd.netSol <= FLOW_EXIT_NET_SOL) { sellAll('flow'); continue; }
      if (heldSlots >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) { sellAll('time'); continue; }
      if (!pos.tp1Done && gain >= TP1_GAIN) { pos.tp1Done = true; sellFraction(TP1_FRACTION, 'tp1'); continue; }

      // pyramid: add only into profit, with a live crowd, respecting caps
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const room = Math.min(
        ADD_SOL * riskScale,
        capSol,
        MAX_POSITION_COST_SOL - costSol,
        MAX_TOTAL_COST_SOL - totalCostSol,
        freeSol - txSol,
      );
      if (
        gain >= ADD_MIN_GAIN &&
        crowd.buyers >= 5 &&
        crowd.netSol > 0 &&
        slot - pos.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
        room >= 0.05
      ) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(room * SOL)),
          max_slippage_bps: 1500,
          client_id: `a-${slot}-${orders.length}`,
        });
        pos.lastAddSlot = slot;
        pos.adds += 1;
        freeSol -= room + txSol;
        totalCostSol += room;
      }
    }

    // ---- new entries: resumptions only ----
    const behind = elapsed >= 15_000 && tradedMints.size < 24;
    const minBuyers = behind ? 4 : MIN_FRESH_BUYERS;
    const minFlow = behind ? 0.25 : MIN_NET_FLOW_SOL;
    const minReal = behind ? 6 : MIN_REAL_SOL;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    // rank candidates by fresh crowd strength so the best resumption gets the slot
    const candidates: Array<{ mint: string; score: number; capSol: number }> = [];
    const batchMints = new Set(batch.events.map((e) => e.mint));
    for (const mint of batchMints) {
      const m = mints.get(mint);
      if (m === undefined) continue;
      if (m.entries >= 2 || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = slot - m.firstSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (m.trades < MIN_TRADES || m.realSol < minReal) continue;
      if (!m.quietSeen && !behind) continue;
      if (m.peakPrice > 0 && m.lastPrice < m.peakPrice * (1 - MAX_DRAWDOWN_FROM_PEAK)) continue;
      const crowd = crowdStats(m);
      if (crowd.buyers < minBuyers || crowd.netSol < minFlow) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol < 0.03) continue;
      candidates.push({ mint, score: crowd.buyers * 2 + crowd.netSol + m.realSol * 0.05, capSol });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const c of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const size = Math.min(PROBE_SOL * riskScale, c.capSol, MAX_TOTAL_COST_SOL - totalCostSol, freeSol - txSol);
      if (size < 0.03) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: 1500,
        client_id: `e-${slot}-${orders.length}`,
      });
      const m = mints.get(c.mint);
      if (m !== undefined) m.entries += 1;
      positions.set(c.mint, {
        entrySlot: slot, peakValueSol: 0, tp1Done: false, tp2Done: false, lastAddSlot: slot, adds: 0,
      });
      freeSol -= size + txSol;
      totalCostSol += size;
      slotsFree -= 1;
    }

    return orders;
  },
});

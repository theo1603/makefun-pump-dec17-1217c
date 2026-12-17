// Second-dip paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: chasing a fresh launch or a vertical candle pays the curve fee twice
// and usually buys somebody else's exit. This bot instead waits for a curve
// that has already proved it can gather real SOL, then buys only after the
// price has cooled well below its own peak -- and only while the creator has
// never sold. The position is then harvested mechanically: a modest take
// profit, a hard stop, a trailing stop once it has moved, a creator-sale
// exit, and a time stop so a dead coin cannot squat in one of the five
// position slots. One buy per coin, ever: no averaging down, no re-entry.
//
// Everything is a pure function of the hello/batch stream: no clock, no
// randomness, no network, no files. The grader runs `node /bot/main.ts`;
// replies are orders, diagnostics would go to stderr (there are none).

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports, as a float for tape maths only
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, approximately

// Entry window, in SOL of real reserve: below the floor the curve is still
// unproven (and the 1%-of-reserve order cap makes the stake dust); above the
// ceiling the coin is priced for completion and the dip is usually a dump.
const REAL_FLOOR = 8;
const REAL_CEILING = 70;
// Buy only once price is at most this share of the coin's own peak price.
const DIP_SHARE = 0.9;
// Stake per coin; the per-reply cap (1% of real reserve) binds first on
// smaller curves, which is exactly the sizing we want.
const STAKE_SOL = 0.4; // the 1%-of-reserve cap binds below ~40 SOL real
const MIN_BUY_SOL = 0.011; // guardrail round trips need >= 0.01 SOL buys
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
// Breadth proof: a dip worth buying has many distinct buyers behind it and
// recent flow that is not dominated by sellers. A one-wallet pump that
// cools off is just that wallet leaving.
const FLOW_WINDOW_SLOTS = 2000;
const MIN_TOTAL_BUYERS = 30;
const MIN_RECENT_BUYERS = 8;
const MAX_SELL_TO_BUY = 0.8;

// Exits, as shares of cost / of the best liquidation value seen.
const TAKE_PROFIT = 0.2;
const STOP_LOSS = 0.3;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.1;
const REAL_DROP = 0.3; // real reserve down this much from its held peak
const MAX_HOLD_SLOTS = 3000;
const HOLD_IF_UP = 0.03; // past the time stop, keep only clear winners

interface Tape {
  creator: string;
  createdSlot: number;
  peakPrice: number;
  creatorSold: boolean;
  attempted: boolean;
  lastTradeSlot: number;
  buyers: Set<string>;
  flow: Array<[number, number, string]>; // slot, signed SOL, user
  flowHead: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best liquidation value, lamports (float)
  peakReal: number; // best real reserve while held, SOL
  creatorSoldAtEntry: boolean;
  exiting: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let firstSlot = -1;
let boughtCoins = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** What selling `tokens` into the curve would return now, fees included. */
function liquidationLamports(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const tok = Number(tokens);
  if (vq <= 0 || vt <= 0 || tok <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + tok);
  return gross * FEE_KEEP;
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { creator: '', createdSlot: slot, peakPrice: 0, creatorSold: false, attempted: false, lastTradeSlot: slot, buyers: new Set(), flow: [], flowHead: 0 };
    tapes.set(mint, t);
  }
  return t;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // A refused or failed order frees the coin / position to try again later;
  // a filled buy starts the holding clock.
  for (const f of batch.fills) {
    const t = tapes.get(f.mint);
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        boughtCoins += 1;
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: batch.slot,
            peakValue: Number(f.quote_lamports),
            peakReal: 0,
            creatorSoldAtEntry: t?.creatorSold ?? false,
            exiting: false,
          });
        }
      } else if (t) {
        t.attempted = false;
      }
    } else if (f.status !== 'filled') {
      const h = held.get(f.mint);
      if (h) h.exiting = false;
    }
  }
  // Positions the harness closed (completion / flatten) leave the book.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      held.delete(mint);
    }
  }

  // Fold this batch's events into the tapes.
  const touched: string[] = [];
  for (const e of batch.events) {
    const t = tapeFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      t.creator = e.creator;
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      t.lastTradeSlot = e.slot;
      if (e.user === t.creator && !e.is_buy) t.creatorSold = true;
      const sol = Number(e.quote_amount) / SOL;
      t.flow.push([e.slot, e.is_buy ? sol : -sol, e.user]);
      if (e.is_buy) t.buyers.add(e.user);
      const p = priceOf(state, e.mint);
      if (p > t.peakPrice) t.peakPrice = p;
      touched.push(e.mint);
    }
  }

  // ---- exits first: freeing a slot matters more than opening one ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const h = held.get(mint);
    if (!h || h.exiting) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const value = liquidationLamports(state, mint, pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (value > h.peakValue) h.peakValue = value;
    const real = Number(curve.real_quote_reserves) / SOL;
    if (real > h.peakReal) h.peakReal = real;
    const age = batch.slot - h.entrySlot;
    const tape = tapes.get(mint);
    const creatorDumped = !!tape && tape.creatorSold && !h.creatorSoldAtEntry;
    const exit =
      value >= cost * (1 + TAKE_PROFIT) ||
      value <= cost * (1 - STOP_LOSS) ||
      (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_GIVEBACK)) ||
      creatorDumped ||
      (age > 20 && h.peakReal > 0 && real <= h.peakReal * (1 - REAL_DROP)) ||
      (age >= MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP));
    if (exit) {
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // ---- entries: proven curve, cooled price, creator still holding ----
  // Guardrail pacing: the run needs round trips on at least 20 coins. If a
  // long stretch of slots has passed with too few buys, widen the net a
  // little rather than finish non-compliant; size stays small either way.
  const elapsed = batch.slot - firstSlot;
  // The final window is 6 hours (roughly 100k slots at recent slot rates),
  // so pace against that: only widen if the coin count is truly behind the
  // 20-coin guardrail, not merely below it early on.
  const behind = (elapsed > 50_000 && boughtCoins < 10) || (elapsed > 80_000 && boughtCoins < 18);
  const realFloor = behind ? 2 : REAL_FLOOR;
  const dipShare = behind ? 0.95 : DIP_SHARE;

  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  for (const mint of new Set(touched)) {
    if (orders.length >= maxOrders || slots <= 0) break;
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!t || !curve || curve.complete || t.attempted) continue;
    if (state.positions.has(mint)) continue;
    if (t.creatorSold) continue;
    const real = Number(curve.real_quote_reserves) / SOL;
    if (real < realFloor || real > REAL_CEILING) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || t.peakPrice <= 0 || price > t.peakPrice * dipShare) continue;
    if (t.buyers.size < MIN_TOTAL_BUYERS) continue;
    while (t.flowHead < t.flow.length && t.flow[t.flowHead][0] < batch.slot - FLOW_WINDOW_SLOTS) t.flowHead += 1;
    if (t.flowHead > 4096) { t.flow = t.flow.slice(t.flowHead); t.flowHead = 0; }
    let buySol = 0;
    let sellSol = 0;
    const recentBuyers = new Set<string>();
    for (let i = t.flowHead; i < t.flow.length; i++) {
      const [, signed, user] = t.flow[i];
      if (signed > 0) { buySol += signed; recentBuyers.add(user); } else sellSol -= signed;
    }
    if (recentBuyers.size < MIN_RECENT_BUYERS) continue;
    if (sellSol > MAX_SELL_TO_BUY * buySol) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = BigInt(Math.round(STAKE_SOL * SOL));
    const amount = cap < stake ? cap : stake;
    if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
    if (free < amount + tx) continue;
    t.attempted = true;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    slots -= 1;
  }
  return orders;
}

await runBot({ onBatch });

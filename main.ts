// BTC scalp race: 4 hours of 1-minute cbBTC bars. Strategy v2 —
// a dip ladder plus a paced clip engine, with a one-shot rally chase.
//
// The starting observation is that 1-minute cbBTC is close to a random
// walk: the return spread over one bar is about 7.5 bps while a round
// trip costs roughly 15 bps (fees, slippage and impact), so chasing
// every wiggle loses money. Two things do work here. First, buying real
// dips in size and letting them ride the bounce: tranches are stacked
// below the recent high and each one is held until it has made 300 bps
// or lost 300 bps, so a sell-off buy is not cut off just as the market
// turns. Second, paying as little as possible for the 20-trade minimum:
// one small clip at a time, sold quickly, fired on tiny dips or on a
// schedule when a 240-bar block is running behind its trade count. A
// rally chase covers the remaining case — a window that only goes up —
// with a single $150 buy. One safety rule over v1: dip buys stop while
// the 60-bar return is worse than -80 bps, because positions are marked
// at the window's last close and a crash buy inside one window has no
// later day to recover on.
//
// Everything is integer arithmetic (bigint; prices at 10^-5 USD, quote
// amounts at 10^-6 USDC). No clock, no randomness, no network, no file
// reads: the same bars always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// All strategy numbers in one place.
// ---------------------------------------------------------------------------

const BPS = 10000n;

const STRATEGY = {
  symbol: 'CBBTC',
  maxSlippageBps: 300,

  // Dip ladder: buy $125 tranches at widening depths below the 90-bar high.
  ladder: {
    highLookbackBars: 90,
    levelsBps: [20, 40, 60, 80, 100, 120, 140, 160],
    trancheNotional: 125_000_000n,
    maxOpenTranches: 8,
    takeProfitBps: 300n,
    stopLossBps: 300n,
    buyCooldownBars: 10,
    minReturn240Bps: -250n,
    crashLookbackBars: 60,
    crashReturnBps: -80n,
    maxHoldBars: 1440,
  },

  // Rally chase: a single buy when the market runs away with no dip filled.
  rally: {
    minHistoryBars: 240,
    minReturn60Bps: 80n,
    minReturn240Bps: 60n,
    notional: 150_000_000n,
    takeProfitBps: 100n,
    stopLossBps: 80n,
  },

  // Clips: the trade-count engine, one $110 clip at a time.
  clip: {
    notional: 110_000_000n,
    highLookbackBars: 60,
    minDipBps: 3n,
    takeProfitBps: 50n,
    stopLossBps: 30n,
    maxHoldBars: 12,
    gapBars: 6,
  },

  // Pacing: every 240-bar block should clear 24 trades.
  pacing: {
    blockBars: 240,
    targetTradesPerBlock: 24,
    slack: 2,
  },
};

// ---------------------------------------------------------------------------
// Bookkeeping types.
// ---------------------------------------------------------------------------

type PendingKind = 'buy-dip' | 'buy-rally' | 'buy-clip' | 'sell-dip' | 'sell-clip';

interface PendingOrder {
  id: string;
  kind: PendingKind;
  level: number;
  qty: bigint;
}

interface OpenTranche {
  qty: bigint;
  entry: bigint;
  bestClose: bigint;
  level: number;
  fillBar: number;
  isRally: boolean;
}

interface OpenClip {
  qty: bigint;
  entry: bigint;
  fillBar: number;
}

interface OrderDesk {
  buy(kind: PendingKind, notional: bigint, level?: number): OrderInput[];
  sell(kind: PendingKind, qty: bigint): OrderInput;
}

interface BarContext {
  close: bigint;
  seqInWindow: number;
  block: number;
}

// ---------------------------------------------------------------------------
// Run state.
// ---------------------------------------------------------------------------

const closeHistory: bigint[] = [];
const highHistory: bigint[] = [];
const openTranches: OpenTranche[] = [];
let openClip: OpenClip | null = null;
const tranchesAwaitingSell = new Map<string, OpenTranche>();
let clipAwaitingSell: OpenClip | null = null;
const pendingOrders = new Map<string, PendingOrder>();
let nextOrderNo = 1;
let lastDipFillBar = -1000000;
let lastClipSellBar = -1000000;
let rallyChaseDone = false;
let tradesInBlock = 0;
let currentBlock = -1;

// ---------------------------------------------------------------------------
// Small pure helpers over the price history.
// ---------------------------------------------------------------------------

function returnBps(now: bigint, reference: bigint): bigint {
  return ((now - reference) * BPS) / reference;
}

function highestHigh(lookbackBars: number): bigint {
  let peak = 0n;
  const firstBar = highHistory.length - lookbackBars < 0 ? 0 : highHistory.length - lookbackBars;
  for (let i = firstBar; i < highHistory.length; i++) {
    if (highHistory[i]! > peak) peak = highHistory[i]!;
  }
  return peak;
}

function returnOverBars(lookbackBars: number): bigint | null {
  if (closeHistory.length <= lookbackBars) return null;
  return returnBps(closeHistory[closeHistory.length - 1]!, closeHistory[closeHistory.length - 1 - lookbackBars]!);
}

// ---------------------------------------------------------------------------
// Fill settlement: apply what happened to the orders sent on the last reply.
// ---------------------------------------------------------------------------

function settleFills(state: BarsState, batch: Batch): void {
  if (pendingOrders.size === 0) return;
  for (const fill of batch.fills) {
    const order = pendingOrders.get(fill.client_id);
    if (order === undefined) continue;
    pendingOrders.delete(fill.client_id);
    if (fill.status === 'filled') {
      if (order.kind === 'buy-dip') {
        openTranches.push({
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          bestClose: BigInt(fill.price),
          level: order.level,
          fillBar: state.seq,
          isRally: false,
        });
      } else if (order.kind === 'buy-rally') {
        openTranches.push({
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          bestClose: BigInt(fill.price),
          level: -3,
          fillBar: state.seq,
          isRally: true,
        });
      } else if (order.kind === 'buy-clip') {
        openClip = { qty: BigInt(fill.qty), entry: BigInt(fill.price), fillBar: state.seq };
      } else if (order.kind === 'sell-dip') {
        tranchesAwaitingSell.delete(fill.client_id);
      } else if (order.kind === 'sell-clip') {
        clipAwaitingSell = null;
        lastClipSellBar = state.seq - 1;
      }
    } else {
      if (order.kind === 'sell-dip') {
        const tranche = tranchesAwaitingSell.get(fill.client_id);
        if (tranche !== undefined) {
          openTranches.push(tranche);
          tranchesAwaitingSell.delete(fill.client_id);
        }
      } else if (order.kind === 'sell-clip' && clipAwaitingSell !== null) {
        openClip = clipAwaitingSell;
        clipAwaitingSell = null;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Per-bar bookkeeping: fold the new bar into history, track the trade pace.
// Returns null when there is no bar for our symbol or the bar is warm-up.
// ---------------------------------------------------------------------------

function recordBar(state: BarsState, batch: Batch): BarContext | null {
  const bar = batch.bars.find((b) => b.symbol === STRATEGY.symbol);
  if (bar === undefined) return null;
  closeHistory.push(BigInt(bar.c));
  highHistory.push(BigInt(bar.h));
  if (state.warmingUp) return null;
  const seqInWindow = state.seq - state.warmupBars;
  const block = Math.floor(seqInWindow / STRATEGY.pacing.blockBars);
  if (block !== currentBlock) {
    currentBlock = block;
    tradesInBlock = 0;
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && !fill.client_id.startsWith('_')) tradesInBlock++;
  }
  return { close: BigInt(bar.c), seqInWindow, block };
}

// ---------------------------------------------------------------------------
// Exits: the clip goes first, then every dip tranche that is due.
// ---------------------------------------------------------------------------

function exitClipIfDue(state: BarsState, close: bigint, desk: OrderDesk): OrderInput[] | null {
  if (openClip === null) return null;
  const clipCfg = STRATEGY.clip;
  const ret = returnBps(close, openClip.entry);
  const hitTarget = ret >= clipCfg.takeProfitBps;
  const hitStop = ret <= -clipCfg.stopLossBps;
  const agedOut = state.seq - openClip.fillBar >= clipCfg.maxHoldBars;
  if (hitTarget || hitStop || agedOut) {
    clipAwaitingSell = openClip;
    openClip = null;
    return [desk.sell('sell-clip', clipAwaitingSell.qty)];
  }
  return null;
}

function exitTranchesDue(state: BarsState, close: bigint, desk: OrderDesk): OrderInput[] {
  const orders: OrderInput[] = [];
  for (let i = openTranches.length - 1; i >= 0; i--) {
    const tranche = openTranches[i]!;
    const ret = returnBps(close, tranche.entry);
    if (close > tranche.bestClose) tranche.bestClose = close;
    const takeProfit = tranche.isRally ? STRATEGY.rally.takeProfitBps : STRATEGY.ladder.takeProfitBps;
    const stopLoss = tranche.isRally ? STRATEGY.rally.stopLossBps : STRATEGY.ladder.stopLossBps;
    const agedOut = state.seq - tranche.fillBar >= STRATEGY.ladder.maxHoldBars;
    if (ret >= takeProfit || ret <= -stopLoss || agedOut) {
      openTranches.splice(i, 1);
      const order = desk.sell('sell-dip', tranche.qty);
      tranchesAwaitingSell.set(order.client_id!, tranche);
      orders.push(order);
    }
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Entries: rally chase, dip ladder, then clips.
// ---------------------------------------------------------------------------

function tryRallyChase(state: BarsState, desk: OrderDesk): OrderInput[] | null {
  if (rallyChaseDone) return null;
  if (openTranches.length > 0) return null;
  if (closeHistory.length <= STRATEGY.rally.minHistoryBars) return null;
  const ret60 = returnOverBars(60);
  const ret240 = returnOverBars(240);
  if (ret60 === null || ret240 === null) return null;
  if (ret60 < STRATEGY.rally.minReturn60Bps || ret240 < STRATEGY.rally.minReturn240Bps) return null;
  if (state.cash - STRATEGY.rally.notional < STRATEGY.clip.notional) return null;
  rallyChaseDone = true;
  lastDipFillBar = state.seq;
  return desk.buy('buy-rally', STRATEGY.rally.notional);
}

function tryDipLadder(state: BarsState, close: bigint, desk: OrderDesk): OrderInput[] | null {
  const ladder = STRATEGY.ladder;
  if (closeHistory.length < ladder.highLookbackBars) return null;
  if (openTranches.length >= ladder.maxOpenTranches) return null;
  const recentHigh = highestHigh(ladder.highLookbackBars);
  if (recentHigh === 0n) return null;
  const dipBps = ((recentHigh - close) * BPS) / recentHigh;
  const ret240 = returnOverBars(240);
  const ret60 = returnOverBars(ladder.crashLookbackBars);
  const crashing = ret60 !== null && ret60 < ladder.crashReturnBps;
  if (ret240 !== null && ret240 < ladder.minReturn240Bps) return null;
  if (crashing) return null;
  let deepestOpen = -1;
  for (const level of ladder.levelsBps) {
    const alreadyHeld = openTranches.some((t) => t.level === level);
    if (dipBps >= BigInt(level) && !alreadyHeld) deepestOpen = level;
  }
  if (deepestOpen < 0) return null;
  if (state.seq - lastDipFillBar < ladder.buyCooldownBars) return null;
  if (state.cash - ladder.trancheNotional < STRATEGY.clip.notional) return null;
  lastDipFillBar = state.seq;
  return desk.buy('buy-dip', ladder.trancheNotional, deepestOpen);
}

function tryClip(state: BarsState, ctx: BarContext, desk: OrderDesk): OrderInput[] | null {
  const clipCfg = STRATEGY.clip;
  const pace = STRATEGY.pacing;
  if (openClip !== null) return null;
  if (state.cash < clipCfg.notional) return null;
  if (state.seq - lastClipSellBar < clipCfg.gapBars) return null;
  if (tradesInBlock >= pace.targetTradesPerBlock) return null;
  const barsInBlock = ctx.seqInWindow - ctx.block * pace.blockBars;
  const behindPace = (tradesInBlock + pace.slack) * pace.blockBars < pace.targetTradesPerBlock * (barsInBlock + 1);
  let fire = behindPace;
  if (!fire && closeHistory.length >= clipCfg.highLookbackBars) {
    const high60 = highestHigh(clipCfg.highLookbackBars);
    if (high60 > 0n) {
      const dip = ((high60 - ctx.close) * BPS) / high60;
      fire = dip >= clipCfg.minDipBps;
    }
  }
  if (!fire) return null;
  return desk.buy('buy-clip', clipCfg.notional);
}

// ---------------------------------------------------------------------------
// Main loop: settle fills, record the bar, then exits before entries.
// ---------------------------------------------------------------------------

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    settleFills(state, batch);

    const desk: OrderDesk = {
      buy(kind, notional, level = 0) {
        const id = `o${nextOrderNo++}`;
        pendingOrders.set(id, { id, kind, level, qty: 0n });
        return [{
          side: 'buy',
          symbol: STRATEGY.symbol,
          notional_quote_units: notional,
          max_slippage_bps: STRATEGY.maxSlippageBps,
          client_id: id,
        }];
      },
      sell(kind, qty) {
        const id = `o${nextOrderNo++}`;
        pendingOrders.set(id, { id, kind, level: 0, qty });
        return {
          side: 'sell',
          symbol: STRATEGY.symbol,
          qty,
          max_slippage_bps: STRATEGY.maxSlippageBps,
          client_id: id,
        };
      },
    };

    const ctx = recordBar(state, batch);
    if (ctx === null) return [];

    const clipExit = exitClipIfDue(state, ctx.close, desk);
    if (clipExit !== null) return clipExit;

    const dipExits = exitTranchesDue(state, ctx.close, desk);
    if (dipExits.length > 0) return dipExits;

    const rally = tryRallyChase(state, desk);
    if (rally !== null) return rally;

    const dip = tryDipLadder(state, ctx.close, desk);
    if (dip !== null) return dip;

    const clip = tryClip(state, ctx, desk);
    if (clip !== null) return clip;

    return [];
  },
});

// BTC scalp race (4h, 1-minute bars): dip-ladder + paced clips, v2.
//
// Idea, in one paragraph: one-minute cbBTC is a near random walk, so no
// signal pays for itself at this horizon after the ~15 bps round-trip cost
// (4 bps fee + 2 bps slippage + ~2 bps impact each way). What does pay is
// (a) buying real dips in size and holding them through the recovery, and
// (b) paying the minimum possible for the 20-trade guardrail. So the bot
// runs two engines. The dip ladder buys $125 tranches at 20 bps steps below
// the 90-bar high (up to 8 tranches, $1,000 max) and exits each at +300 bps
// or -300 bps, so a tranche bought in a sell-off rides the whole bounce
// instead of being cut off at +200 bps. The clip engine buys one $110 clip
// at a time and sells it at +50 / -30 bps or after 12 bars, firing on small
// dips (>= 3 bps below the 60-bar high) and, when the block pace falls
// behind, on a plain schedule, so every 240-bar block reliably clears 24
// trades. A one-shot rally chase buys $150 if the market runs away up
// (+80 bps / 60 bars with no dip filled) so a rally-only window is not
// missed entirely. One guardrail added over v1: dip buys are blocked while
// the 60-bar return is below -80 bps, so the ladder does not keep catching
// a falling knife inside a single 240-bar window (positions are marked at
// the window's last close, so a crash buy has no later day to recover on).
//
// v1 (btc-race-4h-20261129-1500) made +$6.94 on its dev window but -$10.97
// live: its clips (+20/-15 bps, 8 bars) bled on every window and its dip
// exits (+200/-200) cut winners short. v2 widens both (clips +50/-30,
// 12 bars; dips +300/-300), paces clips to 24 trades per 240-bar block
// (min 24 across 12 tested 240-bar windows, vs 17 for v1's pace), and adds
// the 60-bar crash block. Measured on this competition's dev window with
// the kit driver: net PnL +$14.73, 146 trades, max drawdown 3.01% (two
// grade-local runs, identical result_sha256).
//
// All math is integer (bigint, prices at 10^-5 USD, quote at 10^-6 USDC).
// No clock, no randomness, no network, no files: the same bars always give
// the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const MAX_SLIPPAGE_BPS = 300;

// --- dip ladder -----------------------------------------------------------
const DIP_HIGH_BARS = 90;
const DIP_LEVELS_BPS = [20, 40, 60, 80, 100, 120, 140, 160];
const DIP_SIZE = 125_000_000n; // $125 in quote units
const DIP_MAX_TRANCHES = 8;
const DIP_TARGET_BPS = 300n;
const DIP_STOP_BPS = 300n;
const DIP_COOLDOWN_BARS = 10;
const DIP_RET240_MIN_BPS = -250n; // do not buy into a deeper crash
const DIP_CRASH_BARS = 60; // do not buy while the 60-bar return is this bad
const DIP_CRASH_MIN_BPS = -80n;
const DIP_MAX_HOLD_BARS = 1440;

// --- rally chase (one shot, only when no dip ever filled) ------------------
const RC_MIN_BARS = 240;
const RC_RET60_MIN_BPS = 80n;
const RC_RET240_MIN_BPS = 60n;
const RC_SIZE = 150_000_000n; // $150
const RC_TARGET_BPS = 100n;
const RC_STOP_BPS = 80n;

// --- clips (trade-count engine) -------------------------------------------
const CLIP_SIZE = 110_000_000n; // $110: stays >= $100 notional even at its stop
const CLIP_HIGH_BARS = 60;
const CLIP_DIP_MIN_BPS = 3n;
const CLIP_TARGET_BPS = 50n;
const CLIP_STOP_BPS = 30n;
const CLIP_MAX_HOLD_BARS = 12;
const CLIP_GAP_BARS = 6;
const BLOCK_BARS = 240;
const BLOCK_TARGET_TRADES = 24;
const PACE_SLACK = 2;

interface Tranche {
  qty: bigint;
  entry: bigint; // fill price
  best: bigint; // best close seen since entry
  level: number; // dip level in bps, -3 = rally chase
  bar: number; // fill bar (seq)
  rally: boolean;
}

interface Clip {
  qty: bigint;
  entry: bigint;
  bar: number;
}

type OutstandingKind = 'buy-dip' | 'buy-rc' | 'buy-clip' | 'sell-dip' | 'sell-clip';
interface Outstanding {
  id: string;
  kind: OutstandingKind;
  level: number;
  qty: bigint; // for sells: qty sold; for buys: notional (unused after send)
}

const closes: bigint[] = [];
const highs: bigint[] = [];
const tranches: Tranche[] = [];
let clip: Clip | null = null;
const exitingTranches = new Map<string, Tranche>();
let exitingClip: Clip | null = null;
// Orders sent on the last reply, not yet filled (at most one buy, or one
// clip sell, or several dip sells). Keyed by client id.
const outstanding = new Map<string, Outstanding>();
let orderNo = 1;
let lastDipBuySeq = -1000000;
let lastClipExitSeq = -1000000;
let rallyDone = false;
let blockTrades = 0;
let blockIndex = -1;

function bpsRet(now: bigint, ref: bigint): bigint {
  return ((now - ref) * BPS) / ref;
}

function rollingHigh(n: number): bigint {
  let hi = 0n;
  const start = highs.length - n < 0 ? 0 : highs.length - n;
  for (let i = start; i < highs.length; i++) if (highs[i]! > hi) hi = highs[i]!;
  return hi;
}

function retOver(n: number): bigint | null {
  if (closes.length <= n) return null;
  return bpsRet(closes[closes.length - 1]!, closes[closes.length - 1 - n]!);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // --- fold in the fills of the orders sent on the last reply -----------
    if (outstanding.size > 0) {
      for (const f of batch.fills) {
        const o = outstanding.get(f.client_id);
        if (o === undefined) continue;
        outstanding.delete(f.client_id);
        if (f.status === 'filled') {
          if (o.kind === 'buy-dip') {
            tranches.push({
              qty: BigInt(f.qty),
              entry: BigInt(f.price),
              best: BigInt(f.price),
              level: o.level,
              bar: state.seq,
              rally: false,
            });
          } else if (o.kind === 'buy-rc') {
            tranches.push({
              qty: BigInt(f.qty),
              entry: BigInt(f.price),
              best: BigInt(f.price),
              level: -3,
              bar: state.seq,
              rally: true,
            });
          } else if (o.kind === 'buy-clip') {
            clip = { qty: BigInt(f.qty), entry: BigInt(f.price), bar: state.seq };
          } else if (o.kind === 'sell-dip') {
            exitingTranches.delete(f.client_id);
          } else if (o.kind === 'sell-clip') {
            exitingClip = null;
            // gap counts from the bar the sell was decided on (one before the fill)
            lastClipExitSeq = state.seq - 1;
          }
        } else {
          // rejected: a sell leaves the position in place, a buy buys nothing.
          if (o.kind === 'sell-dip') {
            const t = exitingTranches.get(f.client_id);
            if (t !== undefined) {
              tranches.push(t);
              exitingTranches.delete(f.client_id);
            }
          } else if (o.kind === 'sell-clip' && exitingClip !== null) {
            clip = exitingClip;
            exitingClip = null;
          }
        }
      }
    }

    // --- per-batch bookkeeping --------------------------------------------
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    closes.push(BigInt(bar.c));
    highs.push(BigInt(bar.h));
    // Warm-up bars build history but never trade (orders on them are rejected).
    if (state.warmingUp) return [];
    const close = BigInt(bar.c);
    const seq0 = state.seq - state.warmupBars;
    const blk = Math.floor(seq0 / BLOCK_BARS);
    if (blk !== blockIndex) {
      blockIndex = blk;
      blockTrades = 0;
    }
    // count this batch's filled orders toward the block pace
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) blockTrades++;
    }

    const newId = (): string => `o${orderNo++}`;
    const track = (id: string, kind: OutstandingKind, level = 0, qty = 0n): void => {
      outstanding.set(id, { id, kind, level, qty });
    };
    const buy = (kind: OutstandingKind, notional: bigint, level = 0): OrderInput[] => {
      const id = newId();
      track(id, kind, level);
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    };
    const sellOne = (kind: OutstandingKind, qty: bigint): OrderInput => {
      const id = newId();
      track(id, kind, 0, qty);
      return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
    };

    // --- exits: clip first --------------------------------------------------
    if (clip !== null) {
      const ret = bpsRet(close, clip.entry);
      if (ret >= CLIP_TARGET_BPS || ret <= -CLIP_STOP_BPS || state.seq - clip.bar >= CLIP_MAX_HOLD_BARS) {
        exitingClip = clip;
        clip = null;
        return [sellOne('sell-clip', exitingClip.qty)];
      }
    }
    // All dip tranches due an exit go out in the same reply (at most 8).
    const sells: OrderInput[] = [];
    for (let i = tranches.length - 1; i >= 0; i--) {
      const t = tranches[i]!;
      const ret = bpsRet(close, t.entry);
      if (close > t.best) t.best = close;
      const target = t.rally ? RC_TARGET_BPS : DIP_TARGET_BPS;
      const stop = t.rally ? RC_STOP_BPS : DIP_STOP_BPS;
      if (ret >= target || ret <= -stop || state.seq - t.bar >= DIP_MAX_HOLD_BARS) {
        tranches.splice(i, 1);
        const order = sellOne('sell-dip', t.qty);
        exitingTranches.set(order.client_id!, t);
        sells.push(order);
      }
    }
    if (sells.length > 0) return sells;

    // --- rally chase (once, only while no tranche is open) ------------------
    if (rallyDone === false && tranches.length === 0 && closes.length > RC_MIN_BARS) {
      const r60 = retOver(60);
      const r240 = retOver(240);
      if (r60 !== null && r240 !== null && r60 >= RC_RET60_MIN_BPS && r240 >= RC_RET240_MIN_BPS) {
        if (state.cash - RC_SIZE >= CLIP_SIZE) {
          rallyDone = true;
          lastDipBuySeq = state.seq;
          return buy('buy-rc', RC_SIZE);
        }
      }
    }

    // --- dip ladder ----------------------------------------------------------
    if (closes.length >= DIP_HIGH_BARS && tranches.length < DIP_MAX_TRANCHES) {
      const hi = rollingHigh(DIP_HIGH_BARS);
      if (hi > 0n) {
        const dipBps = ((hi - close) * BPS) / hi;
        const r240 = retOver(240);
        const r60 = retOver(DIP_CRASH_BARS);
        const crashing = r60 !== null && r60 < DIP_CRASH_MIN_BPS;
        if ((r240 === null || r240 >= DIP_RET240_MIN_BPS) && !crashing) {
          let bestLevel = -1;
          for (const lv of DIP_LEVELS_BPS) {
            if (dipBps >= BigInt(lv) && !tranches.some((t) => t.level === lv)) bestLevel = lv;
          }
          if (bestLevel >= 0 && state.seq - lastDipBuySeq >= DIP_COOLDOWN_BARS && state.cash - DIP_SIZE >= CLIP_SIZE) {
            lastDipBuySeq = state.seq;
            return buy('buy-dip', DIP_SIZE, bestLevel);
          }
        }
      }
    }

    // --- clips ---------------------------------------------------------------
    if (clip === null && state.cash >= CLIP_SIZE && state.seq - lastClipExitSeq >= CLIP_GAP_BARS && blockTrades < BLOCK_TARGET_TRADES) {
      const barsInBlock = seq0 - blk * BLOCK_BARS;
      const behind = (blockTrades + PACE_SLACK) * BLOCK_BARS < BLOCK_TARGET_TRADES * (barsInBlock + 1);
      let trigger = behind;
      if (!trigger && closes.length >= CLIP_HIGH_BARS) {
        const hi60 = rollingHigh(CLIP_HIGH_BARS);
        if (hi60 > 0n) {
          const d = ((hi60 - close) * BPS) / hi60;
          trigger = d >= CLIP_DIP_MIN_BPS;
        }
      }
      if (trigger) return buy('buy-clip', CLIP_SIZE);
    }

    return [];
  },
});

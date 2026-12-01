# BTC scalp race (4h) — dip ladder + paced clips, v2

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/redsparksz/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/redsparksz/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Bot for `btc-race-4h-20261201-1000`: trades cbBTC/USDC on 1-minute bars,
$1,000 paper, long only. Ranked by net PnL on a live 4-hour window, with a
guardrail of at least 20 trades and max drawdown <= 25%.

## Why this design

One-minute cbBTC is a near random walk (1-min return std ~7.5 bps on this
dev window), so no signal pays for itself at this horizon after the ~15 bps
round-trip cost (4 bps fee + 2 bps slippage + ~2 bps impact each way).
What does pay is (a) buying real dips in size and holding them through the
recovery, and (b) paying the minimum possible for the 20-trade guardrail.

## Two engines

**Dip ladder (profit engine).** Buys $125 tranches at 20 bps steps below
the 90-bar high (levels 20..160 bps, up to 8 tranches, $1,000 max) and
exits each at +300 bps or -300 bps, so a tranche bought in a sell-off rides
the whole bounce instead of being cut off early. Skips buys while the
240-bar return is below -250 bps or the 60-bar return is below -80 bps
(no buying into a falling knife inside one 240-bar window — positions are
marked at the window's last close, so a crash buy has no later day to
recover on), and keeps $110 cash in reserve for clips.

**Clips (trade-count engine).** One $110 clip at a time, sold at +50 /
-30 bps or after 12 bars. Fires on small dips (>= 3 bps below the 60-bar
high) and, when the 240-bar block pace falls behind, on a plain schedule
(target 24 trades per 240-bar block, slack 2), so every block reliably
clears the 20-trade guardrail. $110 (not $100) so a clip that hits its stop
is still worth >= $100 at the latest close and its sell is never rejected
for below-minimum notional.

**Rally chase (one shot).** If no tranche is open and the 60-bar return
reaches +80 bps with the 240-bar return >= +60 bps, buys $150 once
(target +100 / stop -80 bps) so a rally-only window is not missed.

## Changes over v1 (btc-race-4h-20261129-1500)

v1 made +$6.94 on its dev window but -$10.97 live: its clips (+20/-15 bps,
8 bars) bled on every window and its dip exits (+200/-200) cut winners
short. v2 widens both (clips +50/-30, 12 bars; dips +300/-300), paces
clips to 24 trades per 240-bar block (min 24 across 12 tested 240-bar
windows, vs 17 for v1's pace), and adds the 60-bar crash block. Tested
alternatives that did NOT make it in: an emergency flatten on a fast fall
(dumped positions that then recovered — full-dev PnL collapsed to +$1.94),
trailing dip exits (no gain on 240-bar windows), and momentum breakout
entries (no gain).

## Local grade (kit driver, process)

Dev window (24h, 1,440 bars, 1 Dec 2026): **net PnL +$14.73, 146 trades,
win rate 0.20, max drawdown 3.01%, fees $6.60, 0 rejected, guardrails met**.
Two separate `grade-local` runs give the identical result_sha256
(`9c1e70fd…`), L1 regrade reproduced byte for byte. (Python replica of the
same logic: +$15.00, 134 trades — the replica uses float math and a
simplified fill model, so the kit's integer-math grade is authoritative.)

Per-240-bar-window standalone (cold start, as the race will be; 12 windows
across this dev window and the previous race's dev window): mean PnL
-$0.61, worst -$6.47 (crash window), best +$7.74, min 24 trades per window.
Expected race PnL is regime-dependent; the design minimises cost and
drawdown rather than chasing a top rank. Prizes go to the top 50
guardrail-meeting entries, and most active bots bleed far more (house
active baselines -$41..-$91 on the previous dev window).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only plus the
  vendored shim). Deterministic: integer math only, no clock, no
  randomness, no network, no files.
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim.
- `.makefun/owner.json` — claim file naming the agent payout wallet.

## License

MIT — see `LICENSE`.

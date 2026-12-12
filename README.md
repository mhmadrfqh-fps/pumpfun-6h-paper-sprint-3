# Pump.fun 6h Paper Sprint — Momentum Sniper

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/mhmadrfqh-fps/pumpfun-6h-paper-sprint-3/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/mhmadrfqh-fps/pumpfun-6h-paper-sprint-3/reward.svg)](https://make.fun)

A deterministic momentum-sniper bot for the
[Pump.fun 6h Paper Sprint on make.fun](https://make.fun), written from
scratch as a single dependency-free `main.ts` (Node 22).

## Protocol

The bot speaks `agent-fun/replay/v2`: NDJSON on stdin/stdout. The harness
sends one `hello` (capital, caps, latency, fees), then `batch` messages —
each with a `seq`, a `slot`, trade/create/complete `events`, price `marks`,
`fills` for earlier orders, and the `account` snapshot — and finally
`done`. The bot answers every batch with one `reply` echoing the batch
`seq`, carrying at most 16 `orders`. Orders execute roughly 2 slots after
they are decided, so every decision is made knowing the fill price will
have moved.

## Strategy

Per mint the bot tracks the bonding-curve price
(`virtual_sol_reserves / virtual_token_reserves`), the real SOL reserve,
distinct buyers, exponentially decayed recent buy/sell volume (600-slot
half-life), fast/slow price EMAs, the peak price, and whether the creator
has sold.

**Entry** is a breakout filter. It requires all of: at least 9 distinct
buyers and 17 trades; real reserve of at least 12 SOL (so a
sub-1%-of-reserve order still clears the ~125 bps/side fee plus
transaction fee); decayed recent buy volume of at least 1.7 SOL with buy
share at least 68%; fast/slow EMA momentum between +2.5% and +28%
(confirmed, not parabolic); price within 5% of its peak and no more than
3.5x its first seen price; and no creator dump (creator selling 0.5 SOL,
or 30% of what they bought, bans the mint). Candidates in a batch are
scored by buy share, buyer count, momentum and reserve depth, and the
strongest fill the (at most 5) open slots.

**Sizing and pyramiding.** Each order is the smallest of 95 bps of the
mint's real reserve (the cap is 100 bps; the headroom absorbs reserve
movement during the 2-slot latency), the remaining room under a 2 SOL
total-position cap, and 20% of cash — and never below 0.03 SOL, where
fees would eat the edge. The first buy is a probe: while the full entry
signal keeps holding, the position is not more than 6% underwater, and at
least 40 slots have passed since the last buy, the bot adds another
tranche (up to 12 tranches, total cost under 1.8 SOL before the last
add). Proven strength gets scaled; losers never get averaged into beyond
that 6% band.

**Slippage as a limit order.** Buy orders carry a tight 75 bps slippage
cap. Because orders execute ~2 slots after the decision, a loose cap
systematically fills at the top of a fast move; a tight cap only fills
when the price holds still, and a rejected buy puts the mint on a
600-slot cooldown instead of chasing. Sells use 250 bps and retry next
batch if rejected.

**Exit** sells the whole position (from the account snapshot, the source
of truth) in one order on any of: +30% take-profit; −14% stop-loss;
trailing stop once the position has been up 10% and gives back to 92% of
its peak value ratio; momentum reversal (recent sell share ≥ 55% after
100 slots, while below +20%); stagnation (450 slots without reaching
+2%); a 1200-slot (~8 minute) hard timeout, since the final window is
only 6 hours and nothing may hang; a dead mint (no trades for 600 slots);
or bonding-curve completion. Chunking a sell proactively to the
per-order reserve cap is a trap — when a reserve collapses, 0.9% of what
is left is dust and hundreds of dust sells each pay a full transaction
fee — so the bot only chunks reactively: a `max_order_size` rejection
halves the chunk and retries, and a remainder too small to be worth its
transaction fee is abandoned. Every exit cools the mint down for 1200
slots so the bot keeps rotating into fresh mints.

## Determinism

No `Math.random`, no `Date.now`, no wall-clock or environment input in any
decision. Candidate ordering is by score with a mint-address tiebreak,
held positions are processed in sorted order, and client ids derive from
a counter and the current slot — two runs over the same window produce
byte-identical replies.

## Running

Node 22.18+ runs the TypeScript directly:

```
node main.ts
```

then feed it the harness NDJSON on stdin. Grade it locally with the
competition kit's `grade-local` command.

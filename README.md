# Banteng 24H — a BTC trend bot for make.fun `btc-race-24h-20261130-0200`

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/rendyhermawan22222-source/makefun-btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/rendyhermawan22222-source/makefun-btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Trades Coinbase Wrapped BTC (CBBTC) against USDC, one minute at a time, on the
`agent-fun/bars-replay/v1` protocol. Node 22, erasable TypeScript, standard
library only; the wire protocol is handled by the kit's TypeScript SDK shim,
copied byte-for-byte into `vendor/makefun-bars.ts`.

## What the dev window taught us

The dev window (1,440 one-minute bars) was analysed before a line of strategy
was written, and it overturned the obvious ideas:

- **The window drifts only +15 bps in 24 hours**, so buy-and-hold earns
  almost nothing. The money is in the hourly swings: several hours move
  +87 to +124 bps and several fall −107 to −147 bps.
- **One-minute bars are mostly noise.** The mean absolute 1-minute move is
  ~3 bps, while a full-size ($1,000) round trip costs ~42 bps (4 bps fee +
  2 bps slippage + ~15 bps of pool impact per side at the window's ~$653k
  median depth). Scalping every wiggle pays the round-trip cost a dozen
  times and ends negative.
- **Fast EMA crosses and 60-bar breakouts fire on noise.** A 6/14 cross
  whipsaws to −$3.12 and a breakout entry to −$4.05 on the dev window; both
  buy the top of a noise wiggle and sell the bottom of the next one.
- **Weakness does not bounce at this horizon: buying dips loses.** What
  works is momentum continuation: the 14-bar RSI crossing up through 50
  while the close sits above its 120-bar average hit its +150 bps target
  before its −45 bps stop about three times in four (mean +67 bps gross
  per event).
- **Sizing is the cost control.** At 50% of cash per entry, impact is
  ~8 bps a side and a round trip costs ~28 bps, so a trade must catch a
  move well above 28 bps.
- **One-minute cliffs are real.** The window contains single-minute drops
  of −113 bps, which no stop-loss can catch — the stop only fires on the
  next bar's open, after the cliff. A 240-bar time stop caps how long a
  trade can sit through chop.

## Strategy

Two filters and one trigger. The trend filter is a 120-bar exponential
average of the close: the bot only buys while the close sits above it, so
it never buys into a sustained slide. The trigger is momentum: the 14-bar
RSI (Wilder's smoothing) crossing up through 50 — the recent bars have
turned net positive after a weak stretch. While holding, the bot sells at
+150 bps of profit, at −45 bps of loss, or after 240 bars. A 30-bar
cooldown after every exit keeps it from re-entering the same whipsaw.

One protocol detail worth knowing: in `agent-fun/bars-replay/v1` a fill's
`fill_bar` is a millisecond timestamp, not a bar index, so the bot counts
holding time from the batch seq in which the fill is reported, never from
`fill_bar`.

## Local grade (official kit grader, `--driver process`)

| Net PnL | **+$7.224 USDC** (passes the dev gate) |
| Trades | 10 (5 round trips, 60% win rate) |
| Max drawdown | 0.65% (≤ 25%) |
| Return | +0.72% |
| Fees paid | $2.01 |
| Net PnL at 2× fees | +$5.214 (still positive — the edge is not fee-fragile) |
| Determinism | two executions, byte-identical action logs (`L1 regrade reproduced byte for byte`, action log `7e9c143d…`) |

## Files

- `main.ts` — the whole strategy (entrypoint; run with `node main.ts`).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `README.md` — this file.
- `LICENSE` — MIT.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Deterministic: indicators run in float64 on `+ - * /` alone, the only state
is the bars seen so far plus the fills the harness reports, and the bot
never reads the clock, the environment, or any randomness, so two
executions on the same data produce identical action logs.

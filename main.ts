// Banteng 24H — a BTC trend bot for make.fun `btc-race-24h-20261130-0200`.
//
// Trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars, long
// only, one open position at a time, under the agent-fun/bars-replay/v1
// protocol. Node 22, erasable TypeScript, standard library only; the wire
// protocol is handled by the kit's TypeScript SDK shim, copied byte-for-byte
// into vendor/makefun-bars.ts.
//
// What the dev window taught us (measured before a line of strategy was
// written; see README.md for the numbers):
//   - The window drifts only +15 bps in 24 hours, so buy-and-hold earns
//     almost nothing. The money is in the hourly swings: several hours move
//     +87 to +124 bps and several fall -107 to -147 bps.
//   - One-minute bars are mostly noise: the mean absolute 1-minute move is
//     ~3 bps, while a full-size ($1,000) round trip costs ~42 bps (4 bps
//     fee + 2 bps slippage + ~15 bps of pool impact per side at the
//     window's ~$653k median depth). Scalping every wiggle pays the
//     round-trip cost a dozen times and ends negative.
//   - Weakness does not bounce at this horizon: buying dips loses. The bot
//     therefore only buys fresh upturns inside an uptrend and never chases
//     a run that has already gone far.
//   - Sizing is the cost control: the bot spends 50% of cash per entry, so
//     its impact is ~8 bps a side and a round trip costs ~28 bps. A trade
//     must therefore catch a move well above 28 bps, which is why entries
//     need a real trend behind them and exits take profit at +150 bps.
//
// The strategy, in one paragraph: two filters and one trigger. The trend
// filter is a 120-bar exponential average of the close: the bot only buys
// while the close sits above it, so it never buys into a sustained slide.
// The trigger is momentum: the 14-bar RSI (Wilder's smoothing) crossing up
// through 50, i.e. the recent bars have turned net positive after a weak
// stretch. On the dev window that trigger, inside the uptrend filter, hit
// its +150 bps target before its -45 bps stop about three times in four
// (mean +67 bps gross per event), while plain EMA crosses and 60-bar
// breakouts fired on noise and lost. While holding, the bot sells at +150
// bps of profit, at -45 bps of loss, or after 240 bars. A 30-bar cooldown
// after every exit keeps it from re-entering the same whipsaw.
//
// Everything is deterministic: EMAs run in float64 on + - * / alone, the
// only state is the bars seen so far plus the fills the harness reports,
// and the bot never reads the clock, the environment, or any randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- indicator lengths, in bars ---------------------------------------------
const TREND_BARS = 120;

// --- entry filters ----------------------------------------------------------
/** The RSI length, in bars. */
const RSI_BARS = 14;
/** The RSI level whose upward crossing is the entry trigger. */
const RSI_TRIGGER = 50;
/** Bars to wait after an exit before the next entry. */
const COOLDOWN_BARS = 30;

// --- sizing -----------------------------------------------------------------
/** Each entry spends this share of cash, in bps (50%). */
const SIZE_BPS = 5000;

// --- exits, in bps of the entry fill price ----------------------------------
const TAKE_PROFIT_BPS = 150;
const STOP_LOSS_BPS = 45;
/** Exit no matter what after this many bars in a position. */
const MAX_HOLD_BARS = 240;

/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** One exponential average, seeded with the mean of its first `span` closes. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Per-symbol indicator state. */
interface Series {
  trend: Ema;
  /** The 14-bar RSI after this bar's close, once seeded. */
  rsi: number | null;
  /** The RSI after the previous bar. */
  prevRsi: number | null;
  /** Wilder's average gain and loss per bar. */
  avgGain: number;
  avgLoss: number;
  /** Gains and losses seen while the RSI is seeding. */
  warmGains: number[];
  warmLosses: number[];
  /** The close of the previous bar, for the RSI. */
  prevClose: number | null;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { trend: makeEma(TREND_BARS), rsi: null, prevRsi: null, avgGain: 0, avgLoss: 0, warmGains: [], warmLosses: [], prevClose: null };
    series.set(symbol, s);
  }
  return s;
}

/** Fold one bar's close into its symbol's indicators. */
function onBar(symbol: string, close: number): void {
  const s = getSeries(symbol);
  stepEma(s.trend, close);
  s.prevRsi = s.rsi;
  if (s.prevClose !== null) {
    const change = close - s.prevClose;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (s.rsi === null) {
      // Seeding: plain means over the first RSI_BARS changes.
      s.warmGains.push(gain);
      s.warmLosses.push(loss);
      if (s.warmGains.length === RSI_BARS) {
        s.avgGain = s.warmGains.reduce((a, x) => a + x, 0) / RSI_BARS;
        s.avgLoss = s.warmLosses.reduce((a, x) => a + x, 0) / RSI_BARS;
        s.rsi = s.avgLoss === 0 ? 100 : 100 - 100 / (1 + s.avgGain / s.avgLoss);
      }
    } else {
      // Wilder's smoothing: each new bar replaces 1/RSI_BARS of the average.
      s.avgGain = (s.avgGain * (RSI_BARS - 1) + gain) / RSI_BARS;
      s.avgLoss = (s.avgLoss * (RSI_BARS - 1) + loss) / RSI_BARS;
      s.rsi = s.avgLoss === 0 ? 100 : 100 - 100 / (1 + s.avgGain / s.avgLoss);
    }
  }
  s.prevClose = close;
}

// --- position tracking (from the harness's own fill reports) ----------------

let entryPrice = 0; // fill price of the open position, in USDC per CBBTC
let entryBar = -1; // seq of the bar the buy filled on
let lastExitBar = -1000000;

/** Fold the fills of the batch just received into position tracking. */
function onFills(state: BarsState, batch: Batch): void {
  const sym = state.symbols.get(SYMBOL);
  const scale = sym === undefined ? 8 : sym.price_scale;
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
    if (f.side === 'buy') {
      entryPrice = Number(f.price) / 10 ** scale;
      // The fill is reported in this batch, so this batch's seq is the
      // bar the buy filled on. (fill_bar itself is a millisecond
      // timestamp, not a bar index, so it must not be used as one.)
      entryBar = batch.seq;
    } else if (f.side === 'sell') {
      entryPrice = 0;
      entryBar = -1;
      lastExitBar = batch.seq;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  if (state.warmingUp) return [];
  onFills(state, batch);

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return [];
  const close = Number(bar.c) / 10 ** sym.price_scale;
  onBar(SYMBOL, close);

  const s = getSeries(SYMBOL);
  const pos = state.positions.get(SYMBOL);
  const qty = pos?.qty ?? 0n;

  // --- holding: decide the exit --------------------------------------------
  if (qty > 0n && entryPrice > 0) {
    const retBps = ((close - entryPrice) / entryPrice) * 10000;
    const heldBars = batch.seq - entryBar;
    // Exits are only the take-profit, the stop-loss and the time stop.
    // A cross back down or a small give-back is 1-minute noise: the
    // statistics say a cross-up entry reaches +90 bps before -45 bps
    // two times in three, and cutting it short on noise throws that away.
    if (retBps >= TAKE_PROFIT_BPS || retBps <= -STOP_LOSS_BPS || heldBars >= MAX_HOLD_BARS) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // --- flat: decide the entry ----------------------------------------------
  if (qty > 0n) return []; // position exists but no fill seen yet; wait.
  if (s.trend.value === null || s.rsi === null || s.prevRsi === null) return [];
  if (batch.seq - lastExitBar < COOLDOWN_BARS) return [];

  // The trigger: RSI crossing up through 50 — the recent bars have turned
  // net positive after a weak stretch — while the close sits above the
  // 120-bar trend average, so the upturn is inside an uptrend.
  const triggered = s.prevRsi <= RSI_TRIGGER && s.rsi > RSI_TRIGGER;
  if (!triggered) return [];
  if (close <= s.trend.value) return [];

  const room = state.weightRoom(SYMBOL);
  let notional = (state.cash * BigInt(SIZE_BPS)) / 10000n;
  if (notional > room) notional = room;
  if (notional <= 0n) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({ onBatch });

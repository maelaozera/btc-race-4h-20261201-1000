// BTC scalp race bot: breakout-ride with a loss-budgeted dip filler.
//
// Long only, one symbol (CBBTC/USDC), $1,000 paper capital, $100 lots.
// Every decision is made on a closed 1-minute bar and fills at the next
// bar's open, so the bot never reacts inside a minute. All decisions are
// exact integer (bigint) comparisons on bar closes: no clock, no
// environment, no randomness, so the same bars give the same orders on
// every run.
//
// Why this shape (measured on the kit's 1,440-bar dev window, BTC about
// $59k, 1-minute return stdev 7.5 bps, a full $100 round trip costing
// about 14 bps in fee, slippage and pool impact):
//   - 1-minute returns are slightly positively autocorrelated (lag-1
//     +0.11) and breakouts keep running: a close above its 20-bar high
//     gains +36 bps on average over the next 120 bars, while buying
//     deep dips loses (a dip of 40 bps or more falls a further 34 bps
//     on average over 120 bars). So the main engine buys breakouts
//     and rides them, it does not catch falling knives.
//   - A $100 scalp needs to clear about 14 bps of costs, so quick
//     take-profits (20-40 bps) lose: winners pay about +$0.19 while
//     losers pay about -$0.56. Ridden lots win by letting the trend
//     pay: trailing stop 20 bps under the lot's peak close, hard stop
//     60 bps under its cost, hold at most 180 bars, no fixed
//     take-profit.
//   - Breakouts alone trade too rarely in quiet or falling stretches
//     (only 8 trades in the worst 240-bar slice of the dev window,
//     and the race needs at least 20), so a second engine buys
//     shallow dips (15 bps under the 20-bar high when the 60-bar
//     return is up, 25 bps when it is down) with a quick take-profit
//     and a tight stop. Dip lots are deliberately loss-budgeted: the
//     filler may lose at most $1.50 of realised PnL per 120-bar
//     block, then it stops buying dips until the next block. That
//     caps the damage in a falling market while keeping the trade
//     count up everywhere else.
//   - A whole-position stop sells everything when the open position
//     is 80 bps under its cost, so a losing stretch cannot sit
//     through the whole window.
//
// A sell must be worth at least $100 at the latest close unless it
// empties the position, so lots worth less than $100 leave in pairs
// in the whole-position exit, and a lone one goes only when it is
// the whole position left. Orders cap slippage at 100 bps past the
// latest close.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

/** Bars of history before the first decision (the 60-bar trend read needs 61 closes). */
const HISTORY_BARS = 61;
/** Rolling-high window for both engines, in bars. */
const WINDOW_BARS = 20;
/** Most breakout lots held at once. */
const BO_MAX_LOTS = 7;
/** Breakout lot: sell once it has fallen this far under its peak close, in bps. */
const BO_TRAIL_BPS = 20;
/** Breakout lot: sell once it is this far under its own cost, in bps. */
const BO_STOP_BPS = 60;
/** Breakout lot: sell once it is this old, in bars. */
const BO_HOLD_BARS = 180;
/** Most dip lots held at once (both regimes share the count). */
const DIP_MAX_LOTS = 5;
/** Dip lot in an uptrend (60-bar return at or above 0). */
const DIP_UP_DIP_BPS = 15;
const DIP_UP_TP_BPS = 35;
const DIP_UP_STOP_BPS = 50;
const DIP_UP_HOLD_BARS = 60;
/** Dip lot in a downtrend (60-bar return below 0): deeper dip, longer hold. */
const DIP_DN_DIP_BPS = 25;
const DIP_DN_TP_BPS = 40;
const DIP_DN_STOP_BPS = 50;
const DIP_DN_HOLD_BARS = 120;
/** Whole-position stop: sell all when the open position is this far under its cost, in bps. */
const POS_STOP_BPS = 80;
/** A trailing exit only arms once the lot is this far above its cost, in bps. */
const TRAIL_ARM_BPS = 5;
/** Filler loss budget per 120-bar block, in micro-USDC ($1.50). */
const FILLER_BUDGET = 1500000n;
/** Bars per filler budget block. */
const FILLER_BLOCK_BARS = 120;
/** Slippage cap on every order, in bps past the latest close. */
const MAX_SLIPPAGE_BPS = 100;
/** One lot's notional, in USDC. */
const LOT_USDC = 100n;

type LotKind = 'bo' | 'dip' | 'dip_dn';

interface Lot {
  /** Quantity filled, at the symbol's qty_scale. */
  qty: bigint;
  /** What the lot cost, in quote units (fees included). */
  cost: bigint;
  /** Batch seq at which the buy's fill was reported. */
  bar: number;
  /** Which engine bought the lot (drives its exit). */
  kind: LotKind;
  /** Highest close since the fill, for the trailing stop. */
  peak: bigint;
  /** A sell for this lot is out and unfilled. */
  selling: boolean;
}

/** Closes seen so far, oldest first; only the last 256 are kept. */
const closes: bigint[] = [];
/** Open lots, oldest first. */
const lots: Lot[] = [];
/** Buys sent but not yet filled: client id -> the engine that bought. */
const pendingBuys = new Map<string, LotKind>();
/** Sells sent but not yet filled: client id -> the lots they sell. */
const pendingSells = new Map<string, Lot[]>();
let orderNo = 0;
/** Filler budget bookkeeping: the 120-bar block and the dip lots' realised PnL in it. */
let fillerBlock = -1;
let fillerBlockPnl = 0n;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

/** One lot's notional in quote units: $100 at the capital's quote_scale. */
function lotNotional(state: BarsState): bigint {
  return LOT_USDC * 10n ** BigInt(state.hello.capital.quote_scale);
}

/** Whether the close sits at least `dipBps` below the rolling high. */
function dippedBelow(close: bigint, high: bigint, dipBps: number): boolean {
  return (high - close) * BPS >= high * BigInt(dipBps);
}

/** Fold the batch's fills into the lots: buys open lots, sells close them. */
function applyFills(state: BarsState, batch: Batch): void {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  const close = bar === undefined ? null : BigInt(bar.c);
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingBuys.delete(fill.client_id);
      const sold = pendingSells.get(fill.client_id);
      if (sold !== undefined) {
        for (const lot of sold) lot.selling = false;
      }
      pendingSells.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      const qty = BigInt(fill.qty);
      const kind = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (qty === 0n || kind === undefined || close === null) continue;
      lots.push({
        qty,
        cost: BigInt(fill.notional_quote_units),
        bar: state.seq,
        kind,
        peak: close,
        selling: false,
      });
    } else {
      const sold = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (sold === undefined || sold.length === 0) continue;
      // One fill can sell several lots (a pair): split its proceeds
      // pro-rata by quantity, which is exact up to integer truncation.
      const proceeds = BigInt(fill.notional_quote_units);
      const totalQty = sold.reduce((a, lot) => a + lot.qty, 0n);
      for (const lot of sold) {
        if (totalQty > 0n && (lot.kind === 'dip' || lot.kind === 'dip_dn')) {
          const share = (proceeds * lot.qty) / totalQty;
          fillerBlockPnl += share - lot.cost;
        }
        const at = lots.indexOf(lot);
        if (at >= 0) lots.splice(at, 1);
      }
    }
  }
}

/** Whether a held lot exits on this close: its take-profit, stop, hold cap, or trailing stop. */
function lotExits(lot: Lot, value: bigint, close: bigint, age: number): boolean {
  let tp: number;
  let stop: number;
  let hold: number;
  let trail: number | null;
  if (lot.kind === 'bo') {
    tp = -1;
    stop = BO_STOP_BPS;
    hold = BO_HOLD_BARS;
    trail = BO_TRAIL_BPS;
  } else if (lot.kind === 'dip_dn') {
    tp = DIP_DN_TP_BPS;
    stop = DIP_DN_STOP_BPS;
    hold = DIP_DN_HOLD_BARS;
    trail = null;
  } else {
    tp = DIP_UP_TP_BPS;
    stop = DIP_UP_STOP_BPS;
    hold = DIP_UP_HOLD_BARS;
    trail = null;
  }
  // Take-profit: value at least tp bps above its own cost.
  if (tp >= 0 && value * BPS >= lot.cost * BigInt(10000 + tp)) return true;
  // Hard stop: value at least stop bps under its own cost.
  if (value * BPS <= lot.cost * BigInt(10000 - stop)) return true;
  // Hold cap: the lot is too old.
  if (age >= hold) return true;
  // Trailing stop: the lot is in profit and the close has fallen trail
  // bps under the lot's peak close since its fill.
  if (trail !== null && lot.peak > 0n) {
    const inProfit = value * BPS > lot.cost * BigInt(10000 + TRAIL_ARM_BPS);
    const fallen = (lot.peak - close) * BPS >= lot.peak * BigInt(trail);
    if (inProfit && fallen) return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    applyFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > 256) closes.shift();
    for (const lot of lots) {
      if (close > lot.peak) lot.peak = close;
    }
    if (state.warmingUp || closes.length < HISTORY_BARS) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const notional = lotNotional(state);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // The filler budget block: 120-bar blocks counted from the window's first batch.
    const block = Math.floor(state.seq / FILLER_BLOCK_BARS);
    if (block !== fillerBlock) {
      fillerBlock = block;
      fillerBlockPnl = 0n;
    }

    // Exits first: per-lot exits, then the whole-position stop. A sell
    // under the minimum notional is refused unless it empties the
    // position, so lots worth at least the minimum leave on their own,
    // lots under it leave in pairs, and a lone one goes only when it
    // is the whole position left.
    const open: Lot[] = [];
    let totalQty = 0n;
    let totalCost = 0n;
    for (const lot of lots) {
      if (lot.selling) continue;
      open.push(lot);
      totalQty += lot.qty;
      totalCost += lot.cost;
    }
    const sellAll =
      totalCost > 0n &&
      state.value(SYMBOL, totalQty) * BPS <= totalCost * BigInt(10000 - POS_STOP_BPS);
    for (const lot of open) {
      const value = state.value(SYMBOL, lot.qty);
      if (value >= minNotional && lotExits(lot, value, close, state.seq - lot.bar)) {
        const id = nextId('s');
        pendingSells.set(id, [lot]);
        lot.selling = true;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    }
    if (sellAll) {
      const rest = open.filter((lot) => !lot.selling);
      const singles = rest.filter((lot) => state.value(SYMBOL, lot.qty) >= minNotional);
      const under = rest.filter((lot) => state.value(SYMBOL, lot.qty) < minNotional);
      for (const lot of singles) {
        const id = nextId('s');
        pendingSells.set(id, [lot]);
        lot.selling = true;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
      for (let k = 0; k + 1 < under.length; k += 2) {
        const pair = under.slice(k, k + 2);
        const id = nextId('s');
        pendingSells.set(id, pair);
        for (const lot of pair) lot.selling = true;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: pair[0].qty + pair[1].qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
      if (under.length % 2 === 1) {
        const lone = under[under.length - 1];
        if (orders.length === 0 && lots.length === 1) {
          const id = nextId('s');
          pendingSells.set(id, [lone]);
          lone.selling = true;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: lone.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    // Entries. The 60-bar trend decides the dip regime; the breakout
    // engine only needs the 20-bar high.
    const highExcl = closes.slice(-WINDOW_BARS - 1, -1).reduce((a, c) => (c > a ? c : a), 0n);
    const highIncl = closes.slice(-WINDOW_BARS).reduce((a, c) => (c > a ? c : a), 0n);
    const ago60 = closes[closes.length - 61];
    const trendUp = close >= ago60;

    const nBo = lots.filter((lot) => lot.kind === 'bo').length;
    if (nBo < BO_MAX_LOTS && state.cash >= notional && close > highExcl) {
      const id = nextId('b');
      pendingBuys.set(id, 'bo');
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    }

    const nDip = lots.filter((lot) => lot.kind === 'dip' || lot.kind === 'dip_dn').length;
    const budgetOk = fillerBlockPnl > -FILLER_BUDGET;
    if (nDip < DIP_MAX_LOTS && state.cash >= notional && budgetOk) {
      const dipBps = trendUp ? DIP_UP_DIP_BPS : DIP_DN_DIP_BPS;
      if (dippedBelow(close, highIncl, dipBps)) {
        const id = nextId('b');
        const kind: LotKind = trendUp ? 'dip' : 'dip_dn';
        pendingBuys.set(id, kind);
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    }

    return orders.slice(0, 16);
  },
});

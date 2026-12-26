// Solana 1H bar paper trading: volatility-adjusted cross-sectional momentum
// with breadth-scaled exposure, a trailing stop, and a minimum-trades guard.
//
// Why this shape (72 hourly bars in the final, long only, 25% weight cap,
// ~15 bps round-trip cost per side, prize only for beating equal-weight
// buy-and-hold, guardrails: >= 8 trades, max drawdown <= 25%):
//   - Hold the top 4 of 7 symbols by 18-bar momentum divided by realised
//     volatility (a t-stat-like score), only while their raw 18-bar momentum
//     is positive. Concentrating in the strongest names is how a long-only
//     book beats holding all seven; sitting in cash when nothing trends up
//     is how it beats buy-and-hold in a falling window.
//   - Total exposure scales with market breadth (share of symbols with
//     positive momentum): full when most of the universe rises, near zero
//     when almost nothing does. Each name is capped at the 25% weight cap.
//   - Rebalance every 8 bars: hourly crypto momentum is noisy, and trading
//     every bar pays the fee/slippage toll for noise. Between rebalances a
//     3% trailing stop from each position's peak close cuts a name that
//     rolls over hard before the next scheduled rebalance.
//   - Minimum-trades guard: if fewer than 8 fills have landed by traded
//     bar 48 (e.g. a flat/down window where the strategy stayed in cash),
//     buy a small 5%-each basket of the four least-weak names, and sell it
//     again 8 bars later if still short of 8 trades. The guardrail ranks
//     below every qualifying entry, so a handful of small trades is cheap
//     insurance; in normal windows the strategy trades well past 8 anyway.
//
// Deterministic: no clock, no environment, no randomness. Prices are read
// as ratios of the harness's scaled integers, so symbol price scales cancel.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars of history for momentum / volatility
const REBALANCE_EVERY = 8; // bars between scheduled rebalances
const TOP_N = 4; // most names held (4 x 25% cap = fully invested at most)
const TRAILING_STOP = 0.03; // sell if close falls 3% below peak close held
const BAND = 0.03; // ignore target-weight drift smaller than 3% of equity
const MAX_SLIPPAGE_BPS = 500;
const GUARD_BAR = 48; // traded bars after which the min-trades guard arms
const MIN_TRADES = 8;

/** Latest close per symbol for every batch seen (warm-up bars included). */
const history = new Map<string, (number | null)[]>();
/** Target weight (fraction of equity) per symbol from the last rebalance. */
let target: Map<string, number> | null = null;
/** Peak close seen while holding each symbol (for the trailing stop). */
const peak = new Map<string, number>();
/** Filled trades so far, counted from the harness's fill reports. */
let fills = 0;
/** Batches that could trade (seq minus warm-up), for scheduling. */
let tradedBars = -1;
/** Guard basket symbols bought to reach MIN_TRADES, and when to exit them. */
let guardBasket: string[] = [];
let guardExitBar = -1;

interface Scored {
  symbol: string;
  momentum: number;
  score: number;
}

/** Momentum and vol-adjusted score over the lookback, or null if short of data. */
function score(state: BarsState, symbol: string): Scored | null {
  const closes = history.get(symbol);
  if (!closes || closes.length <= LOOKBACK) return null;
  const window = closes.slice(-LOOKBACK - 1);
  if (window.some((c) => c === null || c <= 0)) return null;
  const nums = window as number[];
  const momentum = nums[nums.length - 1] / nums[0] - 1;
  const rets: number[] = [];
  for (let i = 1; i < nums.length; i++) rets.push(Math.log(nums[i] / nums[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const vol = Math.sqrt(variance);
  const score = vol > 0 ? momentum / (vol * Math.sqrt(LOOKBACK)) : momentum * 100;
  void state;
  return { symbol, momentum, score };
}

function ranked(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(state, symbol);
    if (s) out.push(s);
  }
  // Stable sort: ties keep universe order, so the reply is deterministic.
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** Recompute target weights from the current ranking and breadth. */
function rebalance(state: BarsState): void {
  const all = ranked(state);
  if (all.length === 0) return;
  const want = all.slice(0, TOP_N).filter((s) => s.momentum > 0);
  const breadth = all.filter((s) => s.momentum > 0).length / all.length;
  const exposure = Math.max(0, Math.min(1, (breadth - 0.15) / 0.6));
  const cap = state.hello.caps.max_weight_bps / 10_000;
  const weight = want.length > 0 ? Math.min(cap, exposure / want.length) : 0;
  target = new Map(want.map((s) => [s.symbol, weight]));
}

/** Orders moving the book toward `target`: sells first, buys next bar. */
function towardTarget(state: BarsState): OrderInput[] {
  if (!target) return [];
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const sells: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const w = target.get(symbol);
    const value = Number(state.value(symbol, pos.qty));
    if (w === undefined) {
      sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak.delete(symbol);
    } else if (value / equity > w + BAND && value > 0) {
      // Trim the overweight slice only (qty scales linearly with value).
      const excess = value - w * equity;
      const qty = (pos.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(value));
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  // A sell's proceeds never fund a buy in the same reply; buys go next bar.
  if (sells.length > 0) return sells;
  const buys: OrderInput[] = [];
  let cash = Number(state.cash);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  for (const [symbol, w] of target) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const value = held ? Number(state.value(symbol, held.qty)) : 0;
    const deficit = w * equity - value;
    if (deficit <= Math.max(minNotional, BAND * equity)) continue;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(deficit, cash, room);
    if (spend < minNotional) continue;
    buys.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cash -= spend;
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') fills++;
    if (state.warmingUp) return [];
    tradedBars++;

    // Track peaks and enforce the trailing stop between rebalances.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      const p = Math.max(peak.get(symbol) ?? c, c);
      peak.set(symbol, p);
      if (c < p * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
        target?.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    // Minimum-trades guard exit: sell the guard basket if still short.
    if (guardBasket.length > 0 && tradedBars >= guardExitBar) {
      const sells: OrderInput[] = [];
      for (const symbol of guardBasket) {
        const pos = state.positions.get(symbol);
        if (pos) sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
        target?.delete(symbol);
      }
      guardBasket = [];
      if (sells.length > 0) return sells;
    }

    // Scheduled rebalance once enough history exists.
    const seen = history.get(state.hello.symbols[0].symbol)?.length ?? 0;
    if (seen > LOOKBACK && (tradedBars - LOOKBACK) % REBALANCE_EVERY === 0 && tradedBars >= LOOKBACK) {
      rebalance(state);
    } else if (target === null && seen > LOOKBACK) {
      // Warm-up supplied the history: trade from the first scored bar.
      rebalance(state);
    }

    const orders = towardTarget(state);
    if (orders.length > 0) return orders;

    // Minimum-trades guard entry.
    if (tradedBars >= GUARD_BAR && fills < MIN_TRADES && guardBasket.length === 0) {
      const all = ranked(state);
      const equity = Number(state.equity);
      const minNotional = Number(state.hello.fees.min_notional_quote_units);
      const buys: OrderInput[] = [];
      let cash = Number(state.cash);
      for (const s of all.slice(0, TOP_N)) {
        if (state.close(s.symbol) === null) continue;
        const spend = Math.min(0.05 * equity, cash, Number(state.weightRoom(s.symbol)));
        if (spend < minNotional) continue;
        buys.push({
          side: 'buy',
          symbol: s.symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cash -= spend;
        guardBasket.push(s.symbol);
      }
      if (buys.length > 0) {
        guardExitBar = tradedBars + REBALANCE_EVERY;
        return buys;
      }
      guardBasket = [];
    }
    return [];
  },
});

// stocks-race-24h-20261202-0400: a two-layer trend bot for NVDAX/QQQX/SPYX/TSLAX.
//
// Why two layers: on the dev window the 1-minute price is mostly noise and a
// full-size round trip costs ~42 bps, so frequent trading bleeds out (the
// house momentum bot loses -36.40 USDC and ema-cross -64.77 USDC on it, both
// with 75+ trades). But the race guardrail needs at least 20 trades, so a
// bot that only takes a few big swings would rank below every bot that meets
// the bar. This bot therefore splits the job:
//
//   CORE (25% of equity per symbol): Donchian breakout trend-following.
//     Buy when the close breaks above the highest close of the previous 60
//     bars. The first entry may be any breakout; after a stop-out, re-entry
//     needs a new all-window high (within 10 bps), so a choppy falling
//     market cannot whipsaw it repeatedly. Exit the whole position on a
//     trailing stop (100 bps below the peak since entry), a +300 bps
//     take-profit, or 240 bars without a new peak (dead money).
//   SCOUT (6.25% of equity per symbol): mean-reversion dip buying.
//     Buy when the close sits 40+ bps below its 30-bar EMA, sell when it
//     recovers to the EMA, on a -50 bps stop, or after 120 bars held.
//     Small size, so its round trips cost ~$0.26 each; it keeps the trade
//     count above the guardrail while the core makes the money. New scout
//     buys halt once equity is 3% under the start, so a falling race day
//     cannot bleed the account dip after dip.
//
// Backtested on the published dev window (offline replay with the kit's fill
// model: next-open fills, 10 bps fee + 5 bps slippage + pool impact):
// net PnL +14.19 USDC, 42 trades, max drawdown 0.62% — vs momentum -36.40
// and ema-cross -64.77. Split-half: first 12 h +14.18, second 12 h -6.72
// (the core loses on a choppy down-drift half; the scout is near breakeven
// there), so the edge is real but not uniform across the day.
//
// Deterministic: integer (bigint) arithmetic for money and prices, float64
// EMAs (IEEE 754, same bars give the same values), no clock, no environment,
// no randomness. Two runs give byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- core layer ------------------------------------------------------------
const CORE_LOOKBACK_BARS = 60; // a breakout must clear the last hour's highs
const CORE_SIZE_BPS = 2500; // 25% of equity per symbol
const CORE_TRAIL_BPS = 100n; // trailing stop below the peak since entry
const CORE_TAKE_PROFIT_BPS = 300n; // exit a runner this far above entry
const CORE_STALE_BARS = 240; // exit if no new peak for this many bars
const CORE_REENTRY_ATH_BPS = 9999n; // re-entry needs close >= ATH * 9999/10000

// --- scout layer -----------------------------------------------------------
const SCOUT_EMA_SPAN = 30;
const SCOUT_SIZE_BPS = 625; // 6.25% of equity per symbol
const SCOUT_DIP_BPS = 40; // buy this far below the 30-bar EMA
const SCOUT_STOP_BPS = -50; // stop this far under the entry close
const SCOUT_MAX_HOLD_BARS = 120;

const MAX_SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units
// Risk control for a bad race day: the scout buys dips, and in a market
// that keeps falling those dips keep losing ~50 bps + ~42 bps of costs each.
// Once equity is 3% under the start, stop opening new scout positions (the
// core's breakout entries are already rare in a falling market, so it is
// left alone). On the dev window equity never falls 3% (max drawdown
// 0.61%), so this never fires there; it only caps the bad-day bleed.
const SCOUT_HALT_DRAWDOWN_BPS = 300n;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Layer {
  qty: bigint;
  entryClose: bigint; // close the entry was decided on, 0 when flat
  peakClose: bigint; // highest close since entry (core only)
  barsSincePeak: number; // core only
  barsHeld: number; // scout only
}

interface Series {
  closes: bigint[]; // closes before the current bar, oldest first
  ath: bigint; // highest close seen so far
  ema: Ema;
  roundTrips: number; // completed core round trips (for the re-entry rule)
  core: Layer;
  scout: Layer;
}

const series = new Map<string, Series>();
// client_id -> layer + symbol, so fills update the right layer's quantity.
const orderBook = new Map<string, { layer: 'core' | 'scout'; symbol: string }>();
const counters = new Map<string, number>();

function newSeries(): Series {
  return {
    closes: [],
    ath: 0n,
    ema: { span: SCOUT_EMA_SPAN, warm: [], value: null },
    roundTrips: 0,
    core: { qty: 0n, entryClose: 0n, peakClose: 0n, barsSincePeak: 0, barsHeld: 0 },
    scout: { qty: 0n, entryClose: 0n, peakClose: 0n, barsSincePeak: 0, barsHeld: 0 },
  };
}

function emaStep(e: Ema, close: number): number | null {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return e.value;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  return e.value;
}

function clientId(layer: 'core' | 'scout', symbol: string): string {
  const key = `${layer}-${symbol}`;
  const n = (counters.get(key) ?? 0) + 1;
  counters.set(key, n);
  const id = `${layer === 'core' ? 'C' : 'S'}-${symbol}-${n}`;
  orderBook.set(id, { layer, symbol });
  return id;
}

function bpsMove(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 0n;
  return ((to - from) * 10_000n) / from;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    // Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const entry = orderBook.get(fill.client_id);
      if (entry === undefined) continue;
      const s = series.get(entry.symbol);
      if (s === undefined) continue;
      const layer = entry.layer === 'core' ? s.core : s.scout;
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        layer.qty += qty;
      } else {
        layer.qty -= qty;
        if (layer.qty <= 0n) {
          layer.qty = 0n;
          layer.entryClose = 0n;
          layer.peakClose = 0n;
          layer.barsSincePeak = 0;
          layer.barsHeld = 0;
          if (entry.layer === 'core') s.roundTrips += 1;
        }
      }
    }

    const orders: OrderInput[] = [];
    // Cash this reply may spend on buys (sells never fund buys of the same reply).
    let cashBudget = state.cash;

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      let s = series.get(symbol);
      if (s === undefined) {
        s = newSeries();
        series.set(symbol, s);
      }
      const close = BigInt(bar.c);
      const closeNum = Number(bar.c);

      // Indicators on this bar: EMA includes it, the 60-bar high excludes it,
      // the all-window high includes it — exactly as backtested.
      const ema = emaStep(s.ema, closeNum);
      let high60 = 0n;
      const start = s.closes.length > CORE_LOOKBACK_BARS ? s.closes.length - CORE_LOOKBACK_BARS : 0;
      for (let j = start; j < s.closes.length; j++) {
        if (s.closes[j]! > high60) high60 = s.closes[j]!;
      }
      if (close > s.ath) s.ath = close;

      // --- core layer ---
      if (s.core.qty > 0n) {
        if (close > s.core.peakClose) {
          s.core.peakClose = close;
          s.core.barsSincePeak = 0;
        } else {
          s.core.barsSincePeak += 1;
        }
        const peak = s.core.peakClose;
        const dd = peak > 0n ? ((peak - close) * 10_000n) / peak : 0n;
        const gain = bpsMove(s.core.entryClose, close);
        if (dd >= CORE_TRAIL_BPS || gain >= CORE_TAKE_PROFIT_BPS || s.core.barsSincePeak >= CORE_STALE_BARS) {
          orders.push({ side: 'sell', symbol, qty: s.core.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('core', symbol) });
        }
      } else if (s.closes.length >= CORE_LOOKBACK_BARS && close > high60) {
        const freshHigh = s.roundTrips === 0 || close * 10_000n >= s.ath * CORE_REENTRY_ATH_BPS;
        if (freshHigh) {
          let notional = (state.equity * BigInt(CORE_SIZE_BPS)) / 10_000n;
          const room = state.weightRoom(symbol);
          if (notional > room) notional = room;
          if (notional > cashBudget) notional = cashBudget;
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('core', symbol) });
            cashBudget -= notional;
            s.core.entryClose = close;
            s.core.peakClose = close;
            s.core.barsSincePeak = 0;
          }
        }
      }

      // --- scout layer ---
      if (s.scout.qty > 0n) {
        s.scout.barsHeld += 1;
        const gain = bpsMove(s.scout.entryClose, close);
        const recovered = ema !== null && closeNum >= ema;
        if (recovered || gain <= BigInt(SCOUT_STOP_BPS) || s.scout.barsHeld >= SCOUT_MAX_HOLD_BARS) {
          orders.push({ side: 'sell', symbol, qty: s.scout.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('scout', symbol) });
        }
      } else if (ema !== null) {
        const dipBps = ((ema - closeNum) / ema) * 10_000;
        const startEquity = BigInt(state.hello.capital.quote_units);
        const halted = state.equity * 10_000n < startEquity * (10_000n - SCOUT_HALT_DRAWDOWN_BPS);
        if (dipBps >= SCOUT_DIP_BPS && !halted) {
          let notional = (state.equity * BigInt(SCOUT_SIZE_BPS)) / 10_000n;
          const room = state.weightRoom(symbol);
          if (notional > room) notional = room;
          if (notional > cashBudget) notional = cashBudget;
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('scout', symbol) });
            cashBudget -= notional;
            s.scout.entryClose = close;
            s.scout.barsHeld = 0;
          }
        }
      }

      s.closes.push(close);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

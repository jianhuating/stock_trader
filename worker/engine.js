// Zero-dependency JS port of Pulse15 indicators, splitters, backtester, sweep, and portfolio rotation.
// Compatible with both Cloudflare Workers and Node.js.

export const DEFAULT_CONFIG = {
  tickers: ['NVDA', 'AAPL'],
  data: { history_years: 10, cache_dir: 'edge_cache' },
  execution: {
    take_profit_pct: 15.0,
    stop_loss_pct: 10.0,
    max_hold_days: 30,
    cost_per_side_pct: 0.1,
    fill_mode: 'intraday_hl',
    max_open_positions_per_stock: 1,
    enable_trailing_stop: false,
    trail_activation_pct: 10.0,
    trail_distance_pct: 6.0,
    enable_atr_exits: false,
    atr_tp_mult: 2.5,
    atr_sl_mult: 1.5,
    enable_stagnation_exit: false,
    stagnation_min_return_pct: 3.0,
    enable_bounce_confirm: false,
  },
  ranking: {
    metric: 'return_per_day_held',
    min_trades: 2,
    low_confidence_threshold: 5,
  },
  validation: {
    mode: 'fixed',
    fixed: {
      tune_start: '2026-01-01',
      tune_end: '2026-08-31',
      test_start: '2026-09-01',
      test_end: '2026-11-15',
    },
    train_val_test: {
      tune_start: '2016-01-01',
      tune_end: '2025-12-31',
      val_start: '2026-01-01',
      val_end: '2026-08-31',
      test_start: '2026-09-01',
      test_end: '2026-11-15',
    },
    walk_forward: {
      start: '2020-01-01',
      end: '2026-11-15',
      tune_months: 12,
      test_months: 3,
      step_months: 3,
    },
  },
  strategies: {
    breakout: {
      defaults: { lookback_days: 20, volume_mult: 1.5 },
      grid: {
        lookback_days: [10, 15, 20, 30, 40, 55],
        volume_mult: [1.0, 1.2, 1.5, 1.8, 2.0],
      },
    },
    mean_reversion: {
      defaults: { rsi_threshold: 35, dip_pct: 5.0, require_uptrend: true },
      grid: {
        rsi_threshold: [25, 30, 35, 40, 45],
        dip_pct: [3.0, 5.0, 7.0, 10.0],
      },
    },
  },
};

const VALID_TICKER_RE = /^[A-Z0-9.\-^=]{1,20}$/;

export function sanitizeTicker(ticker) {
  const symbol = String(ticker || '').toUpperCase().trim();
  if (!VALID_TICKER_RE.test(symbol)) {
    throw new Error(
      `Invalid ticker '${ticker}'. Use 1–20 characters (letters, digits, '.', '-', '^', '=').`
    );
  }
  return symbol;
}

const round = (v, d = 2) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

export function parseYahooChart(payload) {
  const res = payload?.chart?.result?.[0];
  if (!res) {
    const errDesc = payload?.chart?.error?.description || 'No chart data returned';
    throw new Error(errDesc);
  }
  const timestamps = res.timestamp || [];
  const quote = res.indicators?.quote?.[0] || {};
  const adjArr = res.indicators?.adjclose?.[0]?.adjclose || null;

  const byDate = new Map();
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    const v = quote.volume?.[i] ?? 0;
    if (o == null || h == null || l == null || c == null || !Number.isFinite(c) || c <= 0) {
      continue;
    }
    const adj = adjArr?.[i];
    const ratio = adj != null && Number.isFinite(adj) && adj > 0 ? adj / c : 1.0;
    const dt = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
    byDate.set(dt, {
      time: dt,
      open: o * ratio,
      high: h * ratio,
      low: l * ratio,
      close: c * ratio,
      volume: Number.isFinite(v) ? v : 0,
    });
  }

  const bars = [...byDate.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  if (bars.length === 0) throw new Error('Empty OHLCV series returned from Yahoo Finance');
  return bars;
}

export function computeIndicators(bars, lookbackDays = 20) {
  const n = bars.length;
  const out = new Array(n);

  // Wilder's RSI(14) & ATR(14)
  const rsiAlpha = 1 / 14;
  const atrAlpha = 1 / 14;
  let avgGain = null;
  let avgLoss = null;
  let atrVal = null;
  let prevRsi = null;

  let sum20 = 0;
  let sum200 = 0;
  let volSum20 = 0;

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const c = b.close;

    // SMA20 & SMA200
    sum20 += c;
    if (i >= 20) sum20 -= bars[i - 20].close;
    const sma20 = i >= 19 ? sum20 / 20 : null;

    sum200 += c;
    if (i >= 200) sum200 -= bars[i - 200].close;
    const sma200 = i >= 199 ? sum200 / 200 : null;

    // Prior 20-day avg volume (strictly prior bars)
    if (i >= 1) volSum20 += bars[i - 1].volume;
    if (i >= 21) volSum20 -= bars[i - 21].volume;
    const volSma20 = i >= 20 ? volSum20 / 20 : null;

    // Strictly prior N-day max close
    let priorHigh = null;
    if (i >= lookbackDays) {
      let mx = -Infinity;
      for (let k = i - lookbackDays; k < i; k++) {
        if (bars[k].close > mx) mx = bars[k].close;
      }
      priorHigh = mx;
    }

    // Wilder's RSI(14)
    let rsi14 = null;
    if (i > 0) {
      const delta = c - bars[i - 1].close;
      const gain = delta > 0 ? delta : 0;
      const loss = delta < 0 ? -delta : 0;
      if (avgGain === null) {
        avgGain = gain;
        avgLoss = loss;
      } else {
        avgGain = rsiAlpha * gain + (1 - rsiAlpha) * avgGain;
        avgLoss = rsiAlpha * loss + (1 - rsiAlpha) * avgLoss;
      }
      if (i >= 14) {
        if (avgLoss === 0) {
          rsi14 = avgGain > 0 ? 100.0 : 50.0;
        } else {
          const rs = avgGain / avgLoss;
          rsi14 = 100.0 - 100.0 / (1.0 + rs);
        }
      }
    }

    // Wilder's ATR(14)
    const prevClose = i > 0 ? bars[i - 1].close : b.open;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    atrVal = atrVal === null ? tr : atrAlpha * tr + (1 - atrAlpha) * atrVal;
    const atr14 = i >= 13 ? atrVal : null;

    const dipFromSma20 = sma20 !== null && sma20 > 0 ? ((sma20 - c) / sma20) * 100.0 : null;

    out[i] = {
      ...b,
      prior_high: priorHigh,
      vol_sma_20: volSma20,
      sma_20: sma20,
      sma_200: sma200,
      rsi_14: rsi14,
      rsi_14_prev: prevRsi,
      atr_14: atr14,
      dip_from_sma20_pct: dipFromSma20,
    };
    prevRsi = rsi14;
  }

  return out;
}

export function isEntrySignal(bar, strategy, params, enableBounceConfirm = false) {
  if (strategy === 'breakout') {
    const volMult = Number(params?.volume_mult ?? 1.5);
    if (bar.prior_high == null || bar.vol_sma_20 == null) return false;
    return bar.close > bar.prior_high && bar.volume > volMult * bar.vol_sma_20;
  }

  if (strategy === 'mean_reversion') {
    const rsiThresh = Number(params?.rsi_threshold ?? 35);
    const dipPct = Number(params?.dip_pct ?? 5.0);
    const reqUp = params?.require_uptrend !== undefined ? Boolean(params.require_uptrend) : true;

    const rsiHit = bar.rsi_14 != null && bar.rsi_14 < rsiThresh;
    const dipHit = bar.dip_from_sma20_pct != null && bar.dip_from_sma20_pct >= dipPct;
    if (!rsiHit && !dipHit) return false;

    if (reqUp) {
      if (bar.sma_200 == null || !(bar.close > bar.sma_200)) return false;
    }

    if (enableBounceConfirm) {
      const greenBar = bar.close > bar.open;
      const rsiUp = bar.rsi_14 != null && bar.rsi_14_prev != null && bar.rsi_14 > bar.rsi_14_prev;
      if (!greenBar && !rsiUp) return false;
    }
    return true;
  }

  throw new Error(`Unknown strategy: ${strategy}`);
}

export function computeEntryLevels(entryPrice, atrVal, execCfg) {
  const useAtr = execCfg.enable_atr_exits && atrVal != null && Number.isFinite(atrVal) && atrVal > 0;
  if (useAtr) {
    return {
      tpPrice: entryPrice + execCfg.atr_tp_mult * atrVal,
      slPrice: Math.max(0.01, entryPrice - execCfg.atr_sl_mult * atrVal),
      trailOffset: execCfg.atr_sl_mult * atrVal,
    };
  }
  return {
    tpPrice: entryPrice * (1 + execCfg.take_profit_pct / 100),
    slPrice: entryPrice * (1 - execCfg.stop_loss_pct / 100),
    trailOffset: entryPrice * (execCfg.trail_distance_pct / 100),
  };
}

export function evaluateBarExit({
  high,
  low,
  close,
  entryPrice,
  tpPrice,
  slPrice,
  peakPrice,
  trailingActive,
  trailOffset,
  daysHeld,
  isLastBar,
  execCfg,
}) {
  const intraday = execCfg.fill_mode === 'intraday_hl';
  const refHigh = intraday ? high : close;
  const refLow = intraday ? low : close;

  const newPeak = Math.max(peakPrice, refHigh);
  let newTrailing = trailingActive;
  if (execCfg.enable_trailing_stop && !newTrailing) {
    const actPrice = entryPrice * (1 + execCfg.trail_activation_pct / 100);
    if (refHigh >= actPrice) newTrailing = true;
  }

  let activeStop = slPrice;
  let stopReason = 'stop_loss';
  if (newTrailing) {
    const trailStop = execCfg.enable_atr_exits
      ? newPeak - trailOffset
      : newPeak * (1 - execCfg.trail_distance_pct / 100);
    if (trailStop > activeStop) {
      activeStop = trailStop;
      stopReason = 'trailing_stop';
    }
  }

  let exitReason = null;
  let exitPrice = null;

  if (refLow <= activeStop) {
    exitReason = stopReason;
    exitPrice = intraday ? activeStop : close;
  } else if (!execCfg.enable_trailing_stop && refHigh >= tpPrice) {
    exitReason = 'take_profit';
    exitPrice = intraday ? tpPrice : close;
  } else if (daysHeld >= execCfg.max_hold_days) {
    if (execCfg.enable_stagnation_exit) {
      const curRetPct = (close / entryPrice - 1) * 100;
      if (curRetPct < execCfg.stagnation_min_return_pct) {
        exitReason = 'stagnation_exit';
        exitPrice = close;
      } else if (!newTrailing) {
        newTrailing = true;
      }
    } else {
      exitReason = 'time_limit';
      exitPrice = close;
    }
  }

  if (exitReason === null && isLastBar) {
    exitReason = 'end_of_period';
    exitPrice = close;
  }

  return { exitReason, exitPrice, peakPrice: newPeak, trailingActive: newTrailing };
}

function maxDrawdownPct(values) {
  if (!values.length) return 0;
  let peak = values[0];
  let minDd = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    const dd = (v / peak - 1) * 100;
    if (dd < minDd) minDd = dd;
  }
  return Math.abs(minDd);
}

export function summarizeTrades(trades, windowBars, ranking, equityCurve = null, targetPct = 15.0) {
  const numTrades = trades.length;
  const lowConfidence = numTrades < ranking.low_confidence_threshold;

  let bhRet = 0;
  let bhDd = 0;
  if (windowBars.length >= 2) {
    const first = windowBars[0].close;
    const last = windowBars[windowBars.length - 1].close;
    bhRet = (last / first - 1) * 100;
    bhDd = maxDrawdownPct(windowBars.map((b) => b.close / first));
  }

  if (numTrades === 0) {
    return {
      num_trades: 0,
      low_confidence: true,
      tp_hits: 0,
      sl_hits: 0,
      time_exits: 0,
      eop_exits: 0,
      tp_hit_rate_pct: 0,
      win_rate_pct: 0,
      avg_days_held: 0,
      avg_days_to_tp: null,
      avg_return_pct: 0,
      return_per_day_held: 0,
      total_return_pct: 0,
      max_drawdown_pct: 0,
      buy_and_hold_return_pct: round(bhRet, 2),
      buy_and_hold_max_drawdown_pct: round(bhDd, 2),
    };
  }

  const tpTrades = trades.filter(
    (t) =>
      t.exit_reason === 'take_profit' ||
      (t.exit_reason === 'trailing_stop' && t.gross_return_pct >= targetPct)
  );
  const slTrades = trades.filter((t) => t.exit_reason === 'stop_loss');
  const timeTrades = trades.filter(
    (t) => t.exit_reason === 'time_limit' || t.exit_reason === 'stagnation_exit'
  );
  const eopTrades = trades.filter((t) => t.exit_reason === 'end_of_period');

  const avgDays = trades.reduce((s, t) => s + t.days_held, 0) / numTrades;
  const avgRet = trades.reduce((s, t) => s + t.net_return_pct, 0) / numTrades;
  const rpd = avgDays > 0 ? avgRet / avgDays : 0;
  const wins = trades.filter((t) => t.net_return_pct > 0).length;

  let prod = 1;
  const tradeEq = [1];
  for (const t of trades) {
    prod *= 1 + t.net_return_pct / 100;
    tradeEq.push(prod);
  }
  const totalRet = (prod - 1) * 100;
  const maxDd = equityCurve?.length
    ? maxDrawdownPct(equityCurve.map((p) => p.strategy_equity))
    : maxDrawdownPct(tradeEq);

  return {
    num_trades: numTrades,
    low_confidence: lowConfidence,
    tp_hits: tpTrades.length,
    sl_hits: slTrades.length,
    time_exits: timeTrades.length,
    eop_exits: eopTrades.length,
    tp_hit_rate_pct: round((tpTrades.length / numTrades) * 100, 2),
    win_rate_pct: round((wins / numTrades) * 100, 2),
    avg_days_held: round(avgDays, 2),
    avg_days_to_tp: tpTrades.length
      ? round(tpTrades.reduce((s, t) => s + t.days_held, 0) / tpTrades.length, 2)
      : null,
    avg_return_pct: round(avgRet, 2),
    return_per_day_held: round(rpd, 4),
    total_return_pct: round(totalRet, 2),
    max_drawdown_pct: round(maxDd, 2),
    buy_and_hold_return_pct: round(bhRet, 2),
    buy_and_hold_max_drawdown_pct: round(bhDd, 2),
  };
}

export function sliceBars(indBars, startDate, endDate) {
  return indBars.filter((b) => (!startDate || b.time >= startDate) && (!endDate || b.time <= endDate));
}

export function runBacktest({
  barsFull,
  strategy,
  params = {},
  startDate = null,
  endDate = null,
  execution = null,
  ranking = null,
  precomputedBars = null,
  includeEquityCurve = false,
}) {
  const execCfg = { ...DEFAULT_CONFIG.execution, ...(execution || {}) };
  const rankCfg = { ...DEFAULT_CONFIG.ranking, ...(ranking || {}) };
  const indBars = precomputedBars || computeIndicators(barsFull, Number(params.lookback_days ?? 20));
  const windowBars = sliceBars(indBars, startDate, endDate);

  if (!windowBars.length) {
    return {
      trades: [],
      metrics: summarizeTrades([], windowBars, rankCfg, null, execCfg.take_profit_pct),
      equity_curve: [],
    };
  }

  const cost = execCfg.cost_per_side_pct / 100;
  const trades = [];
  const equityCurve = [];
  const firstClose = windowBars[0].close;

  let inPos = false;
  let entryIdx = -1;
  let entryPrice = 0;
  let tpPrice = 0;
  let slPrice = 0;
  let peakPrice = 0;
  let trailingActive = false;
  let trailOffset = 0;
  let realizedEq = 1.0;

  const n = windowBars.length;
  for (let i = 0; i < n; i++) {
    const b = windowBars[i];
    if (inPos) {
      const daysHeld = i - entryIdx;
      const res = evaluateBarExit({
        high: b.high,
        low: b.low,
        close: b.close,
        entryPrice,
        tpPrice,
        slPrice,
        peakPrice,
        trailingActive,
        trailOffset,
        daysHeld,
        isLastBar: i === n - 1,
        execCfg,
      });
      peakPrice = res.peakPrice;
      trailingActive = res.trailingActive;

      if (res.exitReason !== null && res.exitPrice !== null) {
        const grossRet = (res.exitPrice / entryPrice - 1) * 100;
        const netFactor = (res.exitPrice * (1 - cost)) / (entryPrice * (1 + cost));
        const netRet = (netFactor - 1) * 100;
        realizedEq *= netFactor;

        trades.push({
          entry_date: windowBars[entryIdx].time,
          exit_date: b.time,
          entry_price: round(entryPrice, 4),
          exit_price: round(res.exitPrice, 4),
          tp_price: round(tpPrice, 4),
          sl_price: round(slPrice, 4),
          days_held: daysHeld,
          gross_return_pct: round(grossRet, 2),
          net_return_pct: round(netRet, 2),
          exit_reason: res.exitReason,
          ticker: null,
        });
        inPos = false;
      }

      if (includeEquityCurve) {
        const mtm = inPos
          ? realizedEq * ((b.close * (1 - cost)) / (entryPrice * (1 + cost)))
          : realizedEq;
        equityCurve.push({
          time: b.time,
          strategy_equity: round(mtm, 5),
          bh_equity: round(b.close / firstClose, 5),
        });
      }
      continue;
    }

    if (i < n - 1 && isEntrySignal(b, strategy, params, execCfg.enable_bounce_confirm)) {
      inPos = true;
      entryIdx = i;
      entryPrice = b.close;
      const lvls = computeEntryLevels(entryPrice, b.atr_14, execCfg);
      tpPrice = lvls.tpPrice;
      slPrice = lvls.slPrice;
      trailOffset = lvls.trailOffset;
      peakPrice = entryPrice;
      trailingActive = false;
    }

    if (includeEquityCurve) {
      equityCurve.push({
        time: b.time,
        strategy_equity: round(realizedEq, 5),
        bh_equity: round(b.close / firstClose, 5),
      });
    }
  }

  return {
    trades,
    metrics: summarizeTrades(
      trades,
      windowBars,
      rankCfg,
      includeEquityCurve ? equityCurve : null,
      execCfg.take_profit_pct
    ),
    equity_curve: includeEquityCurve ? equityCurve : [],
  };
}

function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function buildSplits(validation) {
  const v = { ...DEFAULT_CONFIG.validation, ...(validation || {}) };
  if (v.mode === 'fixed') {
    const f = { ...DEFAULT_CONFIG.validation.fixed, ...(v.fixed || {}) };
    return [
      {
        fold_id: 1,
        tune: { label: 'tune', start: f.tune_start, end: f.tune_end },
        val: null,
        test: { label: 'test', start: f.test_start, end: f.test_end },
      },
    ];
  }
  if (v.mode === 'train_val_test') {
    const t = { ...DEFAULT_CONFIG.validation.train_val_test, ...(v.train_val_test || {}) };
    return [
      {
        fold_id: 1,
        tune: { label: 'tune', start: t.tune_start, end: t.tune_end },
        val: { label: 'val', start: t.val_start, end: t.val_end },
        test: { label: 'test', start: t.test_start, end: t.test_end },
      },
    ];
  }
  if (v.mode === 'walk_forward') {
    const w = { ...DEFAULT_CONFIG.validation.walk_forward, ...(v.walk_forward || {}) };
    const folds = [];
    let cursor = w.start;
    let foldId = 1;
    while (foldId <= 60) {
      const tuneStart = cursor;
      const tuneEnd = addDays(addMonths(tuneStart, w.tune_months), -1);
      const testStart = addDays(tuneEnd, 1);
      let testEnd = addDays(addMonths(testStart, w.test_months), -1);
      if (testStart > w.end) break;
      if (testEnd > w.end) testEnd = w.end;
      folds.push({
        fold_id: foldId,
        tune: { label: `fold_${foldId}_tune`, start: tuneStart, end: tuneEnd },
        val: null,
        test: { label: `fold_${foldId}_test`, start: testStart, end: testEnd },
      });
      foldId += 1;
      cursor = addMonths(cursor, w.step_months);
      if (testEnd >= w.end) break;
    }
    return folds;
  }
  throw new Error(`Unsupported validation mode: ${v.mode}`);
}

function sweepWindow(barsFull, strategy, startDate, endDate, execCfg, rankCfg, extraParams = {}) {
  const gridCfg = DEFAULT_CONFIG.strategies[strategy].grid;
  const [xName, yName] =
    strategy === 'breakout' ? ['lookback_days', 'volume_mult'] : ['rsi_threshold', 'dip_pct'];
  const xVals = gridCfg[xName];
  const yVals = gridCfg[yName];

  const indCache = new Map();
  if (strategy === 'mean_reversion') {
    indCache.set(20, computeIndicators(barsFull, 20));
  } else {
    for (const lb of xVals) indCache.set(lb, computeIndicators(barsFull, lb));
  }

  const rows = [];
  for (const xv of xVals) {
    for (const yv of yVals) {
      const params = { ...extraParams, [xName]: xv, [yName]: yv };
      const pre = strategy === 'breakout' ? indCache.get(xv) : indCache.get(20);
      const res = runBacktest({
        barsFull,
        strategy,
        params,
        startDate,
        endDate,
        execution: execCfg,
        ranking: rankCfg,
        precomputedBars: pre,
      });
      rows.push({
        params,
        x_name: xName,
        x_val: xv,
        y_name: yName,
        y_val: yv,
        metrics: res.metrics,
        eligible: res.metrics.num_trades >= rankCfg.min_trades,
      });
    }
  }

  const metric = rankCfg.metric;
  rows.sort((a, b) => {
    const ea = a.eligible ? 1 : 0;
    const eb = b.eligible ? 1 : 0;
    if (eb !== ea) return eb - ea;
    const pa = Number(a.metrics[metric] ?? 0);
    const pb = Number(b.metrics[metric] ?? 0);
    if (pb !== pa) return pb - pa;
    return Number(b.metrics.tp_hit_rate_pct ?? 0) - Number(a.metrics.tp_hit_rate_pct ?? 0);
  });

  return {
    ranked: rows,
    best: rows[0],
    axes: { x_name: xName, x_vals: xVals, y_name: yName, y_vals: yVals },
  };
}

export function runSweep({
  barsFull,
  strategy,
  validation = null,
  execution = null,
  ranking = null,
  extraParams = {},
}) {
  const execCfg = { ...DEFAULT_CONFIG.execution, ...(execution || {}) };
  const rankCfg = { ...DEFAULT_CONFIG.ranking, ...(ranking || {}) };
  const valCfg = { ...DEFAULT_CONFIG.validation, ...(validation || {}) };
  const folds = buildSplits(valCfg);
  if (!folds.length) throw new Error('Validation configuration produced 0 split folds');

  if (valCfg.mode === 'fixed' || valCfg.mode === 'train_val_test') {
    const fold = folds[0];
    const { ranked, best, axes } = sweepWindow(
      barsFull,
      strategy,
      fold.tune.start,
      fold.tune.end,
      execCfg,
      rankCfg,
      extraParams
    );
    const bestParams = best.params;
    const tuneRes = runBacktest({
      barsFull,
      strategy,
      params: bestParams,
      startDate: fold.tune.start,
      endDate: fold.tune.end,
      execution: execCfg,
      ranking: rankCfg,
      includeEquityCurve: true,
    });
    const valRes = fold.val
      ? runBacktest({
          barsFull,
          strategy,
          params: bestParams,
          startDate: fold.val.start,
          endDate: fold.val.end,
          execution: execCfg,
          ranking: rankCfg,
          includeEquityCurve: true,
        })
      : null;
    const testRes = runBacktest({
      barsFull,
      strategy,
      params: bestParams,
      startDate: fold.test.start,
      endDate: fold.test.end,
      execution: execCfg,
      ranking: rankCfg,
      includeEquityCurve: true,
    });

    return {
      mode: valCfg.mode,
      strategy,
      folds,
      axes,
      grid_results: ranked,
      best_params: bestParams,
      tune: { range: fold.tune, ...tuneRes },
      val: fold.val && valRes ? { range: fold.val, ...valRes } : null,
      test: { range: fold.test, ...testRes },
    };
  }

  // Walk-forward
  const foldResults = [];
  const allOosTrades = [];
  let lastRanked = [];
  let lastAxes = {};
  for (const fold of folds) {
    const { ranked, best, axes } = sweepWindow(
      barsFull,
      strategy,
      fold.tune.start,
      fold.tune.end,
      execCfg,
      rankCfg,
      extraParams
    );
    const oosRes = runBacktest({
      barsFull,
      strategy,
      params: best.params,
      startDate: fold.test.start,
      endDate: fold.test.end,
      execution: execCfg,
      ranking: rankCfg,
      includeEquityCurve: true,
    });
    allOosTrades.push(...oosRes.trades);
    foldResults.push({
      fold,
      best_params: best.params,
      tune_metrics: best.metrics,
      test_metrics: oosRes.metrics,
      test_trades: oosRes.trades,
    });
    lastRanked = ranked;
    lastAxes = axes;
  }

  const aggMetrics = summarizeTrades(allOosTrades, [], rankCfg, null, execCfg.take_profit_pct);
  const lastFold = foldResults[foldResults.length - 1];
  return {
    mode: valCfg.mode,
    strategy,
    folds,
    axes: lastAxes,
    grid_results: lastRanked,
    best_params: lastFold.best_params,
    walk_forward_folds: foldResults,
    tune: { range: lastFold.fold.tune, trades: [], metrics: lastFold.tune_metrics, equity_curve: [] },
    val: null,
    test: {
      range: { label: 'walk_forward_oos', start: folds[0].test.start, end: folds[folds.length - 1].test.end },
      trades: allOosTrades,
      metrics: aggMetrics,
      equity_curve: [],
    },
  };
}

export function runPortfolioRotation({
  barsByTicker,
  strategy,
  params = {},
  startDate = null,
  endDate = null,
  execution = null,
  ranking = null,
  maxPositions = 2,
  enableIdleCashParking = false,
  idleCashBars = null,
  idleCashTicker = 'VOO',
}) {
  const execCfg = { ...DEFAULT_CONFIG.execution, ...(execution || {}) };
  const rankCfg = { ...DEFAULT_CONFIG.ranking, ...(ranking || {}) };
  const maxSlots = Math.max(1, Number(maxPositions) || 2);
  const lookback = Number(params.lookback_days ?? 20);
  const cost = execCfg.cost_per_side_pct / 100;

  const byTickerDate = new Map();
  const dateSet = new Set();

  for (const [sym, barsFull] of Object.entries(barsByTicker)) {
    const ind = computeIndicators(barsFull, lookback);
    const win = sliceBars(ind, startDate, endDate);
    if (!win.length) continue;
    const dateMap = new Map();
    for (const b of win) {
      dateMap.set(b.time, {
        bar: b,
        signal: isEntrySignal(b, strategy, params, execCfg.enable_bounce_confirm),
      });
      dateSet.add(b.time);
    }
    byTickerDate.set(sym, dateMap);
  }

  const dates = [...dateSet].sort();
  if (!dates.length) {
    return {
      trades: [],
      equity_curve: [],
      metrics: {
        ...summarizeTrades([], [], rankCfg, null, execCfg.take_profit_pct),
        time_in_market_pct: 0,
        benchmark_ticker: idleCashTicker,
      },
    };
  }

  // Build benchmark close series aligned to dates
  let benchCloses = [];
  let benchLabel = idleCashTicker.toUpperCase();
  const benchWin = idleCashBars ? sliceBars(idleCashBars, startDate, endDate) : [];
  if (benchWin.length) {
    const bMap = new Map(benchWin.map((b) => [b.time, b.close]));
    let last = benchWin[0].close;
    benchCloses = dates.map((d) => {
      if (bMap.has(d)) last = bMap.get(d);
      return last;
    });
  } else {
    benchLabel = 'Equal-Wt Watchlist';
    const firstCloseBySym = new Map();
    const lastCloseBySym = new Map();
    for (const [sym, dMap] of byTickerDate.entries()) {
      const firstVal = dMap.values().next().value.bar.close;
      firstCloseBySym.set(sym, firstVal);
      lastCloseBySym.set(sym, firstVal);
    }
    benchCloses = dates.map((d) => {
      let sum = 0;
      for (const [sym, dMap] of byTickerDate.entries()) {
        if (dMap.has(d)) lastCloseBySym.set(sym, dMap.get(d).bar.close);
        sum += lastCloseBySym.get(sym) / firstCloseBySym.get(sym);
      }
      return sum / byTickerDate.size;
    });
  }

  const benchBase = benchCloses[0] || 1;
  let cash = 1.0;
  const openPos = new Map();
  const lastPrice = new Map();
  const trades = [];
  const equityCurve = [];
  let slotDaysInvested = 0;

  for (let i = 0; i < dates.length; i++) {
    const dt = dates[i];
    const isLast = i === dates.length - 1;

    if (enableIdleCashParking && cash > 0 && i > 0 && benchCloses[i - 1] > 0) {
      const rBench = benchCloses[i] / benchCloses[i - 1] - 1;
      if (Number.isFinite(rBench)) cash *= 1 + rBench;
    }

    // Check exits
    for (const [sym, pos] of [...openPos.entries()]) {
      const rec = byTickerDate.get(sym)?.get(dt);
      if (!rec) continue;
      const b = rec.bar;
      lastPrice.set(sym, b.close);
      pos.daysHeld += 1;

      const res = evaluateBarExit({
        high: b.high,
        low: b.low,
        close: b.close,
        entryPrice: pos.entryPrice,
        tpPrice: pos.tpPrice,
        slPrice: pos.slPrice,
        peakPrice: pos.peakPrice,
        trailingActive: pos.trailingActive,
        trailOffset: pos.trailOffset,
        daysHeld: pos.daysHeld,
        isLastBar: isLast,
        execCfg,
      });
      pos.peakPrice = res.peakPrice;
      pos.trailingActive = res.trailingActive;

      if (res.exitReason !== null && res.exitPrice !== null) {
        const grossRet = (res.exitPrice / pos.entryPrice - 1) * 100;
        const netFactor = (res.exitPrice * (1 - cost)) / (pos.entryPrice * (1 + cost));
        const netRet = (netFactor - 1) * 100;
        cash += pos.allocated * netFactor;

        trades.push({
          ticker: sym,
          entry_date: pos.entryDate,
          exit_date: dt,
          entry_price: round(pos.entryPrice, 4),
          exit_price: round(res.exitPrice, 4),
          tp_price: round(pos.tpPrice, 4),
          sl_price: round(pos.slPrice, 4),
          days_held: pos.daysHeld,
          gross_return_pct: round(grossRet, 2),
          net_return_pct: round(netRet, 2),
          exit_reason: res.exitReason,
        });
        openPos.delete(sym);
      }
    }

    // Check entries
    const freeSlots = maxSlots - openPos.size;
    if (freeSlots > 0 && !isLast && cash > 0) {
      const candidates = [];
      for (const [sym, dMap] of byTickerDate.entries()) {
        if (openPos.has(sym)) continue;
        const rec = dMap.get(dt);
        if (!rec || !rec.signal) continue;
        const b = rec.bar;
        const score =
          strategy === 'breakout'
            ? b.volume / Math.max(b.vol_sma_20 || 1, 1)
            : -(b.rsi_14 ?? 50);
        candidates.push({ score, sym, bar: b });
      }
      candidates.sort((a, b) => b.score - a.score);
      const chosen = candidates.slice(0, freeSlots);
      if (chosen.length) {
        const allocEach = cash / freeSlots;
        for (const c of chosen) {
          const lvls = computeEntryLevels(c.bar.close, c.bar.atr_14, execCfg);
          cash -= allocEach;
          lastPrice.set(c.sym, c.bar.close);
          openPos.set(c.sym, {
            ticker: c.sym,
            entryDate: dt,
            entryPrice: c.bar.close,
            tpPrice: lvls.tpPrice,
            slPrice: lvls.slPrice,
            peakPrice: c.bar.close,
            trailingActive: false,
            trailOffset: lvls.trailOffset,
            allocated: allocEach,
            daysHeld: 0,
          });
        }
      }
    }

    // Mark to market
    let invested = 0;
    for (const [sym, pos] of openPos.entries()) {
      const curClose = byTickerDate.get(sym)?.get(dt)?.bar.close ?? lastPrice.get(sym) ?? pos.entryPrice;
      invested += pos.allocated * ((curClose * (1 - cost)) / (pos.entryPrice * (1 + cost)));
    }
    slotDaysInvested += openPos.size;
    equityCurve.push({
      time: dt,
      strategy_equity: round(cash + invested, 5),
      bh_equity: round(benchCloses[i] / benchBase, 5),
    });
  }

  const baseMetrics = summarizeTrades(trades, [], rankCfg, equityCurve, execCfg.take_profit_pct);
  const eqVals = equityCurve.map((p) => p.strategy_equity);
  const bhVals = equityCurve.map((p) => p.bh_equity);

  return {
    trades,
    equity_curve: equityCurve,
    metrics: {
      ...baseMetrics,
      total_return_pct: round((eqVals[eqVals.length - 1] - 1) * 100, 2),
      max_drawdown_pct: round(maxDrawdownPct(eqVals), 2),
      buy_and_hold_return_pct: round((bhVals[bhVals.length - 1] - 1) * 100, 2),
      buy_and_hold_max_drawdown_pct: round(maxDrawdownPct(bhVals), 2),
      time_in_market_pct: round((slotDaysInvested / (dates.length * maxSlots)) * 100, 1),
      benchmark_ticker: benchLabel,
    },
  };
}

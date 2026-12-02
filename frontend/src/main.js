import { createChart, CrosshairMode } from 'lightweight-charts';

const TICKERS_STORAGE_KEY = 'pulse15.tickers';

const state = {
  ticker: 'NVDA',
  tickers: ['NVDA', 'AAPL'],
  strategy: 'breakout',
  period: 'tune', // 'tune' | 'val' | 'test'
  config: null,
  lastRun: null,
  lastSweep: null,
  selectedTradeIndex: -1,
};

let chart = null;
let candleSeries = null;
let volumeSeries = null;
let sma20Series = null;
let sma200Series = null;
let stratEqSeries = null;
let benchEqSeries = null;
let activePriceLines = [];

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function initChart() {
  const container = $('#chart-container');
  chart = createChart(container, {
    layout: {
      background: { color: '#0b0f17' },
      textColor: '#9fb0c9',
    },
    grid: {
      vertLines: { color: '#182134' },
      horzLines: { color: '#182134' },
    },
    crosshair: { mode: CrosshairMode.Normal },
    rightPriceScale: { borderColor: '#243047' },
    timeScale: { borderColor: '#243047', timeVisible: false },
    autoSize: true,
  });

  candleSeries = chart.addCandlestickSeries({
    upColor: '#22c55e',
    downColor: '#ef4444',
    borderUpColor: '#22c55e',
    borderDownColor: '#ef4444',
    wickUpColor: '#22c55e',
    wickDownColor: '#ef4444',
  });

  volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: 'volume' },
    priceScaleId: '',
  });
  volumeSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.82, bottom: 0 },
  });

  sma20Series = chart.addLineSeries({
    color: '#06b6d4',
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: false,
  });

  sma200Series = chart.addLineSeries({
    color: '#f59e0b',
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: false,
  });

  stratEqSeries = chart.addLineSeries({
    color: '#3b82f6',
    lineWidth: 2,
    visible: false,
    title: 'Portfolio',
  });

  benchEqSeries = chart.addLineSeries({
    color: '#f59e0b',
    lineWidth: 1.5,
    lineStyle: 2,
    visible: false,
    title: 'Benchmark',
  });
}

function isRotationMode() {
  return Boolean($('#tog-rotation')?.checked);
}

function getExecutionConfig() {
  return {
    take_profit_pct: parseFloat($('#inp-tp').value) || 15.0,
    stop_loss_pct: parseFloat($('#inp-sl').value) || 10.0,
    max_hold_days: parseInt($('#inp-max-days').value, 10) || 30,
    cost_per_side_pct: parseFloat($('#inp-cost').value) || 0.1,
    fill_mode: $('#inp-fill-mode').value,
    max_open_positions_per_stock: 1,
    enable_trailing_stop: Boolean($('#tog-trailing')?.checked),
    trail_activation_pct: Number.isFinite(parseFloat($('#inp-trail-act')?.value))
      ? parseFloat($('#inp-trail-act').value)
      : 10.0,
    trail_distance_pct: parseFloat($('#inp-trail-dist')?.value) || 6.0,
    enable_atr_exits: Boolean($('#tog-atr')?.checked),
    atr_tp_mult: parseFloat($('#inp-atr-tp')?.value) || 2.5,
    atr_sl_mult: parseFloat($('#inp-atr-sl')?.value) || 1.5,
    enable_stagnation_exit: Boolean($('#tog-stagnation')?.checked),
    stagnation_min_return_pct: Number.isFinite(parseFloat($('#inp-stag-min')?.value))
      ? parseFloat($('#inp-stag-min').value)
      : 3.0,
    enable_bounce_confirm: Boolean($('#tog-bounce')?.checked),
  };
}

function syncEnhancementsUI() {
  $('#sub-trailing').classList.toggle('hidden', !$('#tog-trailing').checked);
  $('#sub-atr').classList.toggle('hidden', !$('#tog-atr').checked);
  $('#sub-stagnation').classList.toggle('hidden', !$('#tog-stagnation').checked);
  $('#sub-rotation').classList.toggle('hidden', !$('#tog-rotation').checked);

  const count = [
    '#tog-trailing',
    '#tog-atr',
    '#tog-stagnation',
    '#tog-bounce',
    '#tog-rotation',
  ].filter((sel) => $(sel).checked).length;
  $('#active-enhancements-badge').textContent = `${count} ON`;
}

function getStrategyParams() {
  if (state.strategy === 'breakout') {
    return {
      lookback_days: parseInt($('#inp-lookback').value, 10) || 20,
      volume_mult: parseFloat($('#inp-vol-mult').value) || 1.5,
    };
  }
  return {
    rsi_threshold: parseFloat($('#inp-rsi').value) || 35,
    dip_pct: parseFloat($('#inp-dip-pct').value) || 5.0,
    require_uptrend: $('#inp-uptrend').checked,
  };
}

function setStrategyParams(params) {
  if (state.strategy === 'breakout') {
    if (params.lookback_days != null) $('#inp-lookback').value = params.lookback_days;
    if (params.volume_mult != null) $('#inp-vol-mult').value = params.volume_mult;
  } else {
    if (params.rsi_threshold != null) $('#inp-rsi').value = params.rsi_threshold;
    if (params.dip_pct != null) $('#inp-dip-pct').value = params.dip_pct;
    if (params.require_uptrend != null) $('#inp-uptrend').checked = Boolean(params.require_uptrend);
  }
}

function getValidationConfig() {
  const mode = $('#inp-val-mode').value;
  return {
    mode,
    fixed: {
      tune_start: $('#inp-fixed-tune-start').value,
      tune_end: $('#inp-fixed-tune-end').value,
      test_start: $('#inp-fixed-test-start').value,
      test_end: $('#inp-fixed-test-end').value,
    },
    train_val_test: {
      tune_start: $('#inp-tvt-tune-start').value,
      tune_end: $('#inp-tvt-tune-end').value,
      val_start: $('#inp-tvt-val-start').value,
      val_end: $('#inp-tvt-val-end').value,
      test_start: $('#inp-tvt-test-start').value,
      test_end: $('#inp-tvt-test-end').value,
    },
    walk_forward: {
      start: $('#inp-wf-start').value,
      end: $('#inp-wf-end').value,
      tune_months: parseInt($('#inp-wf-tune-mo').value, 10) || 12,
      test_months: parseInt($('#inp-wf-test-mo').value, 10) || 3,
      step_months: parseInt($('#inp-wf-step-mo').value, 10) || 3,
    },
  };
}

function getActiveDateRange() {
  const val = getValidationConfig();
  if (val.mode === 'fixed') {
    return state.period === 'test'
      ? { start: val.fixed.test_start, end: val.fixed.test_end, label: 'Test' }
      : { start: val.fixed.tune_start, end: val.fixed.tune_end, label: 'Tune' };
  }
  if (val.mode === 'train_val_test') {
    if (state.period === 'val') {
      return { start: val.train_val_test.val_start, end: val.train_val_test.val_end, label: 'Validation' };
    }
    if (state.period === 'test') {
      return { start: val.train_val_test.test_start, end: val.train_val_test.test_end, label: 'Test' };
    }
    return { start: val.train_val_test.tune_start, end: val.train_val_test.tune_end, label: 'Tune' };
  }
  // walk_forward
  return { start: val.walk_forward.start, end: val.walk_forward.end, label: 'Walk-Forward' };
}

function showBanner(message, type = 'warn') {
  const el = $('#status-banner');
  if (!message) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.className = `banner ${type === 'error' ? 'error' : ''}`;
}

function fmtPct(v, signed = true) {
  if (v == null || Number.isNaN(v)) return '—';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${Number(v).toFixed(2)}%`;
}

function renderMetrics(metrics) {
  $('#kpi-tp-rate').textContent = fmtPct(metrics.tp_hit_rate_pct, false);
  $('#kpi-tp-sub').textContent = `${metrics.tp_hits} TP / ${metrics.num_trades} trades`;

  $('#kpi-days').textContent = metrics.num_trades ? `${metrics.avg_days_held}d` : '—';
  $('#kpi-days-tp').textContent =
    metrics.avg_days_to_tp != null ? `Avg to +15%: ${metrics.avg_days_to_tp}d` : 'Avg to +15%: —';

  const rpd = $('#kpi-ret-day');
  rpd.textContent = metrics.num_trades ? `${fmtPct(metrics.return_per_day_held)}/d` : '—';
  rpd.className = `kpi-value ${metrics.return_per_day_held > 0 ? 'pos' : metrics.return_per_day_held < 0 ? 'neg' : ''}`;
  $('#kpi-avg-ret').textContent = `Avg / trade: ${fmtPct(metrics.avg_return_pct)}`;

  const tot = $('#kpi-total-ret');
  tot.textContent = fmtPct(metrics.total_return_pct);
  tot.className = `kpi-value ${metrics.total_return_pct > 0 ? 'pos' : metrics.total_return_pct < 0 ? 'neg' : ''}`;
  $('#kpi-bh-ret').textContent = `B&H: ${fmtPct(metrics.buy_and_hold_return_pct)}`;

  $('#kpi-dd').textContent =
    metrics.max_drawdown_pct > 0 ? `-${Number(metrics.max_drawdown_pct).toFixed(2)}%` : '0.00%';
  $('#kpi-bh-dd').textContent =
    metrics.buy_and_hold_max_drawdown_pct > 0
      ? `B&H DD: -${Number(metrics.buy_and_hold_max_drawdown_pct).toFixed(2)}%`
      : 'B&H DD: 0.00%';

  const tr = $('#kpi-trades');
  tr.textContent = String(metrics.num_trades);
  tr.className = `kpi-value ${metrics.low_confidence ? 'warn' : ''}`;
  const tim =
    metrics.time_in_market_pct != null ? ` · In mkt ${metrics.time_in_market_pct}%` : '';
  $('#kpi-conf').textContent = metrics.low_confidence
    ? `Low conf (<5) · Win ${fmtPct(metrics.win_rate_pct, false)}${tim}`
    : `Win: ${fmtPct(metrics.win_rate_pct, false)}${tim}`;

  if (metrics.low_confidence) {
    showBanner(
      `Low-confidence sample: only ${metrics.num_trades} trade${metrics.num_trades === 1 ? '' : 's'} in this window (threshold: 5). Widen the validation split on the left to test across more market regimes.`
    );
  } else {
    showBanner(null);
  }
}

function clearPriceLines() {
  for (const line of activePriceLines) {
    candleSeries.removePriceLine(line);
  }
  activePriceLines = [];
}

function showTradeLevels(trade) {
  clearPriceLines();
  if (!trade) return;
  activePriceLines.push(
    candleSeries.createPriceLine({
      price: trade.tp_price,
      color: '#22c55e',
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: true,
      title: `TP ${trade.entry_date}`,
    }),
    candleSeries.createPriceLine({
      price: trade.sl_price,
      color: '#ef4444',
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: true,
      title: `SL ${trade.entry_date}`,
    }),
    candleSeries.createPriceLine({
      price: trade.entry_price,
      color: '#3b82f6',
      lineWidth: 1,
      lineStyle: 3,
      axisLabelVisible: true,
      title: 'ENTRY',
    })
  );
}

function setChartMode(mode) {
  const isPortfolio = mode === 'portfolio';
  candleSeries.applyOptions({ visible: !isPortfolio });
  volumeSeries.applyOptions({ visible: !isPortfolio });
  sma20Series.applyOptions({ visible: !isPortfolio });
  sma200Series.applyOptions({ visible: !isPortfolio });
  stratEqSeries.applyOptions({ visible: isPortfolio });
  benchEqSeries.applyOptions({ visible: isPortfolio });
  if (isPortfolio) clearPriceLines();
}

function renderPortfolioChart(equityCurve, benchLabel) {
  setChartMode('portfolio');
  stratEqSeries.setData(
    equityCurve.map((pt) => ({ time: pt.time, value: Number(((pt.strategy_equity - 1) * 100).toFixed(2)) }))
  );
  benchEqSeries.setData(
    equityCurve.map((pt) => ({ time: pt.time, value: Number(((pt.bh_equity - 1) * 100).toFixed(2)) }))
  );
  benchEqSeries.applyOptions({ title: benchLabel || 'Benchmark' });
  chart.timeScale().fitContent();
}

function renderChart(priceData, trades) {
  setChartMode('candles');
  candleSeries.setData(priceData.candles);
  volumeSeries.setData(priceData.volumes);
  sma20Series.setData(priceData.sma_20);
  sma200Series.setData(priceData.sma_200);

  const markers = [];
  for (const t of trades) {
    markers.push({
      time: t.entry_date,
      position: 'belowBar',
      color: '#3b82f6',
      shape: 'arrowUp',
      text: `BUY $${t.entry_price.toFixed(1)}`,
    });
    const isWin = t.net_return_pct >= 0;
    const tag =
      t.exit_reason === 'take_profit'
        ? 'TP'
        : t.exit_reason === 'trailing_stop'
          ? 'TRAIL'
          : t.exit_reason === 'stop_loss'
            ? 'SL'
            : t.exit_reason === 'stagnation_exit'
              ? 'STAG'
              : t.exit_reason === 'time_limit'
                ? '30D'
                : 'EOP';
    markers.push({
      time: t.exit_date,
      position: 'aboveBar',
      color: isWin ? '#22c55e' : '#ef4444',
      shape: 'arrowDown',
      text: `${tag} ${fmtPct(t.net_return_pct)}`,
    });
  }
  markers.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  candleSeries.setMarkers(markers);

  if (trades.length > 0) {
    showTradeLevels(trades[trades.length - 1]);
  } else {
    clearPriceLines();
  }
  chart.timeScale().fitContent();
}

function renderTradesTable(trades) {
  const tbody = $('#trade-tbody');
  tbody.replaceChildren();
  $('#trade-count-badge').textContent = `${trades.length} trade${trades.length === 1 ? '' : 's'}`;

  if (trades.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.style.textAlign = 'center';
    td.style.color = '#8ea0bc';
    td.textContent = 'No trades triggered in this period.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  trades.forEach((t, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.tradeIdx = String(idx);
    if (idx === trades.length - 1) tr.classList.add('active-row');

    const cells = [
      { text: t.entry_date, val: t.entry_date },
      { text: t.exit_date, val: t.exit_date },
      { text: `$${t.entry_price.toFixed(2)}`, val: t.entry_price },
      { text: `$${t.exit_price.toFixed(2)}`, val: t.exit_price },
      { text: `${t.days_held}d`, val: t.days_held },
      {
        text: fmtPct(t.net_return_pct),
        val: t.net_return_pct,
        cls: t.net_return_pct >= 0 ? 'pos' : 'neg',
      },
      { reason: t.exit_reason, val: t.exit_reason },
    ];

    for (const c of cells) {
      const td = document.createElement('td');
      td.dataset.value = String(c.val);
      if (c.cls) td.className = c.cls;
      if (c.reason) {
        const span = document.createElement('span');
        span.className = `reason-pill reason-${c.reason}`;
        span.textContent = c.reason.replaceAll('_', ' ');
        td.appendChild(span);
      } else {
        if (c === cells[0] && t.ticker) {
          const tag = document.createElement('span');
          tag.className = 'ticker-tag';
          tag.textContent = t.ticker;
          td.appendChild(tag);
          td.appendChild(document.createTextNode(c.text));
        } else {
          td.textContent = c.text;
        }
      }
      tr.appendChild(td);
    }

    tr.addEventListener('click', () => {
      $$('#trade-tbody tr').forEach((r) => r.classList.remove('active-row'));
      tr.classList.add('active-row');
      if (!isRotationMode()) showTradeLevels(t);
    });

    tbody.appendChild(tr);
  });
}

// Sortable Table (invoker commands + fallback + moveBefore/appendChild without innerHTML rebuild)
function initSortableTable() {
  const table = $('#trade-table');
  const tbody = $('#trade-tbody');
  const status = $('#table-status');
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  function reorder(orderedRows) {
    for (const row of orderedRows) {
      if (typeof tbody.moveBefore === 'function') {
        tbody.moveBefore(row, null);
      } else {
        tbody.appendChild(row);
      }
    }
  }

  function sortBy(button) {
    const th = button.closest('th');
    if (!th || tbody.rows.length <= 1) return;
    const direction = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';

    for (const header of table.tHead.rows[0].cells) {
      header.removeAttribute('aria-sort');
    }
    th.setAttribute('aria-sort', direction);

    const idx = th.cellIndex;
    const type = th.dataset.type;
    const factor = direction === 'ascending' ? 1 : -1;
    const rows = [...tbody.rows];
    const keyed = rows.map((row) => ({
      row,
      val: row.cells[idx]?.dataset.value ?? row.cells[idx]?.textContent.trim() ?? '',
    }));

    keyed.sort((a, b) =>
      factor * (type === 'number' ? Number(a.val) - Number(b.val) : collator.compare(a.val, b.val))
    );
    const ordered = keyed.map((k) => k.row);

    if (typeof table.startViewTransition === 'function') {
      table.startViewTransition(() => reorder(ordered));
    } else {
      reorder(ordered);
    }

    status.textContent = `Sorted by ${button.textContent.trim()}, ${direction}, ${ordered.length} rows`;
  }

  table.addEventListener('command', (event) => {
    if (event.command === '--sort') sortBy(event.source);
  });

  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    for (const button of table.tHead.querySelectorAll('button[command="--sort"]')) {
      button.addEventListener('click', () => sortBy(button));
    }
  }
}

function heatColor(val, eligible) {
  if (!eligible) return 'rgba(100, 116, 139, 0.16)';
  if (val > 0) {
    const alpha = Math.min(0.65, 0.15 + val * 0.35);
    return `rgba(34, 197, 94, ${alpha.toFixed(2)})`;
  }
  if (val < 0) {
    const alpha = Math.min(0.65, 0.15 + Math.abs(val) * 0.35);
    return `rgba(239, 68, 68, ${alpha.toFixed(2)})`;
  }
  return 'rgba(148, 163, 184, 0.14)';
}

function renderHeatmap(sweepData) {
  const wrap = $('#heatmap-container');
  wrap.replaceChildren();
  const { axes, grid_results, best_params } = sweepData;

  const lookup = new Map();
  for (const row of grid_results) {
    lookup.set(`${row.x_val}|${row.y_val}`, row);
  }

  const tbl = document.createElement('table');
  tbl.className = 'heatmap-table';

  const thead = document.createElement('thead');
  const hrow = document.createElement('tr');
  const corner = document.createElement('th');
  corner.textContent = `${axes.y_name} \\ ${axes.x_name}`;
  hrow.appendChild(corner);

  for (const xv of axes.x_vals) {
    const th = document.createElement('th');
    th.textContent = String(xv);
    hrow.appendChild(th);
  }
  thead.appendChild(hrow);
  tbl.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const yv of axes.y_vals) {
    const tr = document.createElement('tr');
    const yth = document.createElement('th');
    yth.textContent = String(yv);
    tr.appendChild(yth);

    for (const xv of axes.x_vals) {
      const cellData = lookup.get(`${xv}|${yv}`);
      const td = document.createElement('td');
      td.className = 'heatmap-cell';

      const m = cellData.metrics;
      td.style.background = heatColor(m.return_per_day_held, cellData.eligible);

      const isBest =
        best_params[axes.x_name] === xv && best_params[axes.y_name] === yv;
      if (isBest) td.classList.add('selected');

      const main = document.createElement('span');
      main.className = 'hm-main';
      main.textContent = m.num_trades ? `${fmtPct(m.return_per_day_held)}/d` : '0 tr';

      const sub = document.createElement('span');
      sub.className = 'hm-sub';
      sub.textContent = `${m.num_trades}t · ${m.tp_hit_rate_pct.toFixed(0)}% TP`;

      td.append(main, sub);
      td.title = `Trades: ${m.num_trades}, Avg Ret: ${fmtPct(m.avg_return_pct)}, Avg Days: ${m.avg_days_held}d`;
      td.addEventListener('click', () => {
        $$('.heatmap-cell').forEach((c) => c.classList.remove('selected'));
        td.classList.add('selected');
        setStrategyParams(cellData.params);
        runSingleBacktest();
      });

      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  tbl.appendChild(tbody);
  wrap.appendChild(tbl);

  // OOS comparison strip
  const strip = $('#sweep-oos-strip');
  strip.replaceChildren();
  const addChip = (label, m) => {
    if (!m) return;
    const span = document.createElement('span');
    span.className = 'badge-subtle';
    span.textContent = `${label}: ${fmtPct(m.return_per_day_held)}/d (${m.num_trades}t, ${m.tp_hit_rate_pct.toFixed(0)}% TP)`;
    strip.appendChild(span);
  };
  addChip('Tune', sweepData.tune?.metrics);
  if (sweepData.val) addChip('Val', sweepData.val.metrics);
  addChip('Test', sweepData.test?.metrics);
}

async function runPortfolioRotationUI() {
  const range = getActiveDateRange();
  const params = getStrategyParams();
  const execution = getExecutionConfig();
  const maxPos = parseInt($('#inp-max-pos').value, 10) || 2;
  const parkIdle = Boolean($('#tog-idle-park').checked);
  const idleEtf = ($('#inp-idle-etf').value || 'VOO').trim().toUpperCase();

  $('#chart-title').textContent = `Portfolio Rotation (${state.tickers.join(', ')}) — ${range.label} (${range.start} → ${range.end})`;
  $('#chart-subtitle').textContent = parkIdle
    ? `Cumulative return (%) vs ${idleEtf} benchmark. Up to ${maxPos} concurrent slots; idle cash parked in ${idleEtf}.`
    : `Cumulative return (%) vs ${idleEtf} benchmark. Up to ${maxPos} concurrent slots; idle cash held at 0%.`;

  try {
    const res = await fetch('/api/portfolio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tickers: state.tickers,
        strategy: state.strategy,
        params,
        start_date: range.start,
        end_date: range.end,
        execution,
        max_positions: maxPos,
        enable_idle_cash_parking: parkIdle,
        idle_cash_ticker: idleEtf,
      }),
    });
    if (!res.ok) throw new Error((await res.json()).detail || 'Portfolio simulation failed');
    const data = await res.json();
    state.lastRun = data;

    renderMetrics(data.metrics);
    $('#kpi-bh-ret').textContent = `${data.metrics.benchmark_ticker}: ${fmtPct(data.metrics.buy_and_hold_return_pct)}`;
    renderPortfolioChart(data.equity_curve, data.metrics.benchmark_ticker);
    renderTradesTable(data.trades);
  } catch (err) {
    showBanner(`Portfolio error: ${err.message}`, 'error');
  }
}

async function runSingleBacktest() {
  if (isRotationMode()) {
    return runPortfolioRotationUI();
  }
  const range = getActiveDateRange();
  const params = getStrategyParams();
  const execution = getExecutionConfig();
  const lookback = params.lookback_days || 20;

  $('#chart-title').textContent = `${state.ticker} — ${range.label} (${range.start} → ${range.end})`;
  $('#chart-subtitle').textContent =
    'Candlesticks with SMA20 (cyan), SMA200 (amber), and buy/sell markers. Click any trade row to inspect its TP and SL levels.';

  try {
    const [pricesRes, runRes] = await Promise.all([
      fetch(
        `/api/prices?ticker=${encodeURIComponent(state.ticker)}&start_date=${range.start}&end_date=${range.end}&lookback_days=${lookback}`
      ),
      fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticker: state.ticker,
          strategy: state.strategy,
          params,
          start_date: range.start,
          end_date: range.end,
          execution,
        }),
      }),
    ]);

    if (!pricesRes.ok) throw new Error((await pricesRes.json()).detail || 'Failed to load prices');
    if (!runRes.ok) throw new Error((await runRes.json()).detail || 'Backtest failed');

    const prices = await pricesRes.json();
    const run = await runRes.json();
    state.lastRun = run;

    $('#data-range-badge').textContent = `${prices.data_min_date} → ${prices.data_max_date}`;
    renderMetrics(run.metrics);
    renderChart(prices, run.trades);
    renderTradesTable(run.trades);
  } catch (err) {
    showBanner(`Error: ${err.message}`, 'error');
  }
}

async function runParameterSweep() {
  const btn = $('#btn-run-sweep');
  btn.disabled = true;
  btn.textContent = 'Sweeping…';

  try {
    const extra_params =
      state.strategy === 'mean_reversion'
        ? { require_uptrend: $('#inp-uptrend').checked }
        : {};

    const res = await fetch('/api/sweep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticker: state.ticker,
        strategy: state.strategy,
        validation: getValidationConfig(),
        execution: getExecutionConfig(),
        extra_params,
      }),
    });
    if (!res.ok) throw new Error((await res.json()).detail || 'Sweep failed');

    const sweep = await res.json();
    state.lastSweep = sweep;
    setStrategyParams(sweep.best_params);
    renderHeatmap(sweep);
    await runSingleBacktest();
    return true;
  } catch (err) {
    showBanner(`Sweep error: ${err.message}`, 'error');
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Sweep';
  }
}

function syncValidationUI() {
  const mode = $('#inp-val-mode').value;
  $('#split-fixed').classList.toggle('hidden', mode !== 'fixed');
  $('#split-tvt').classList.toggle('hidden', mode !== 'train_val_test');
  $('#split-wf').classList.toggle('hidden', mode !== 'walk_forward');
  $('#btn-period-val').classList.toggle('hidden', mode !== 'train_val_test');

  if (mode !== 'train_val_test' && state.period === 'val') {
    state.period = 'tune';
    $$('#period-toggle .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.period === state.period)
    );
  }
}

function saveTickers() {
  try {
    localStorage.setItem(TICKERS_STORAGE_KEY, JSON.stringify(state.tickers));
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function loadSavedTickers() {
  try {
    const raw = localStorage.getItem(TICKERS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.map((t) => String(t).trim().toUpperCase()).filter(Boolean);
    }
  } catch {
    // Ignore malformed storage
  }
  return null;
}

function renderTickerPills() {
  const container = $('#ticker-pills');
  container.replaceChildren();
  const canRemove = state.tickers.length > 1;

  for (const symbol of state.tickers) {
    const chip = document.createElement('span');
    chip.className = `ticker-chip${symbol === state.ticker ? ' active' : ''}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `seg-btn${symbol === state.ticker ? ' active' : ''}`;
    btn.dataset.ticker = symbol;
    btn.textContent = symbol;
    chip.appendChild(btn);

    if (canRemove) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'ticker-remove';
      rm.dataset.removeTicker = symbol;
      rm.setAttribute('aria-label', `Remove ${symbol}`);
      rm.title = `Remove ${symbol}`;
      rm.textContent = '×';
      chip.appendChild(rm);
    }

    container.appendChild(chip);
  }
}

function selectTicker(symbol, triggerSweep = true) {
  const clean = symbol.trim().toUpperCase();
  if (!clean) return;
  if (!state.tickers.includes(clean)) {
    state.tickers.push(clean);
    saveTickers();
  }
  state.ticker = clean;
  renderTickerPills();
  if (triggerSweep) runParameterSweep();
}

async function removeTicker(symbol) {
  if (state.tickers.length <= 1) return;
  const idx = state.tickers.indexOf(symbol);
  if (idx === -1) return;

  state.tickers.splice(idx, 1);
  saveTickers();

  // Best-effort cleanup of local parquet cache so removed tickers stay clean
  fetch(`/api/tickers/${encodeURIComponent(symbol)}`, { method: 'DELETE' }).catch(() => {});

  const wasActive = state.ticker === symbol;
  if (wasActive) {
    state.ticker = state.tickers[Math.min(idx, state.tickers.length - 1)];
  }
  renderTickerPills();
  if (wasActive) {
    await runParameterSweep();
  }
}

function bindEvents() {
  $('#ticker-pills').addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-remove-ticker]');
    if (rmBtn) {
      removeTicker(rmBtn.dataset.removeTicker);
      return;
    }
    const btn = e.target.closest('[data-ticker]');
    if (!btn) return;
    selectTicker(btn.dataset.ticker, true);
  });

  $('#ticker-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#inp-ticker');
    const symbol = input.value.trim().toUpperCase();
    if (!symbol) return;

    const prevTicker = state.ticker;
    const existed = state.tickers.includes(symbol);
    const loadBtn = $('#btn-load-ticker');
    loadBtn.disabled = true;
    loadBtn.textContent = '…';
    try {
      state.ticker = symbol;
      const ok = await runParameterSweep();
      if (ok) {
        selectTicker(symbol, false);
        input.value = '';
      } else if (!existed) {
        state.ticker = prevTicker;
      }
    } finally {
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load';
    }
  });

  $$('[data-strategy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.strategy = btn.dataset.strategy;
      $$('[data-strategy]').forEach((b) => b.classList.toggle('active', b === btn));
      $('#params-breakout').classList.toggle('hidden', state.strategy !== 'breakout');
      $('#params-mean-reversion').classList.toggle('hidden', state.strategy !== 'mean_reversion');
      runParameterSweep();
    });
  });

  $$('[data-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.period = btn.dataset.period;
      $$('[data-period]').forEach((b) => b.classList.toggle('active', b === btn));
      runSingleBacktest();
    });
  });

  $('#inp-val-mode').addEventListener('change', () => {
    syncValidationUI();
    runParameterSweep();
  });

  $('#btn-apply-run').addEventListener('click', runSingleBacktest);
  $('#btn-run-sweep').addEventListener('click', runParameterSweep);

  const enhTriggers = [
    '#tog-trailing',
    '#tog-atr',
    '#tog-stagnation',
    '#tog-bounce',
    '#tog-rotation',
    '#tog-idle-park',
  ];
  for (const sel of enhTriggers) {
    $(sel).addEventListener('change', () => {
      syncEnhancementsUI();
      if (sel === '#tog-rotation' || sel === '#tog-idle-park') {
        runSingleBacktest();
      } else {
        runParameterSweep();
      }
    });
  }

  for (const sel of ['#inp-trail-act', '#inp-trail-dist', '#inp-atr-tp', '#inp-atr-sl', '#inp-stag-min', '#inp-max-pos', '#inp-idle-etf']) {
    $(sel).addEventListener('change', runSingleBacktest);
  }

  $('#preset-2026').addEventListener('click', () => {
    $('#inp-val-mode').value = 'fixed';
    $('#inp-fixed-tune-start').value = '2026-01-01';
    $('#inp-fixed-tune-end').value = '2026-08-31';
    $('#inp-fixed-test-start').value = '2026-09-01';
    $('#inp-fixed-test-end').value = '2026-11-15';
    syncValidationUI();
    runParameterSweep();
  });

  $('#preset-10y').addEventListener('click', () => {
    $('#inp-val-mode').value = 'train_val_test';
    $('#inp-tvt-tune-start').value = '2016-01-01';
    $('#inp-tvt-tune-end').value = '2025-12-31';
    $('#inp-tvt-val-start').value = '2026-01-01';
    $('#inp-tvt-val-end').value = '2026-08-31';
    $('#inp-tvt-test-start').value = '2026-09-01';
    $('#inp-tvt-test-end').value = '2026-11-15';
    syncValidationUI();
    runParameterSweep();
  });
}

async function boot() {
  initChart();
  initSortableTable();
  bindEvents();

  try {
    const cfgRes = await fetch('/api/config');
    if (cfgRes.ok) {
      state.config = await cfgRes.json();
      const saved = loadSavedTickers();
      if (saved) {
        state.tickers = saved;
      } else {
        state.tickers = [
          ...new Set([
            ...(state.config.tickers || ['NVDA', 'AAPL']),
            ...(state.config.cached_tickers || []),
          ]),
        ];
        saveTickers();
      }
      if (!state.tickers.includes(state.ticker)) {
        state.ticker = state.tickers[0];
      }
      renderTickerPills();
      const v = state.config.validation;
      $('#inp-val-mode').value = v.mode;
      $('#inp-fixed-tune-start').value = v.fixed.tune_start;
      $('#inp-fixed-tune-end').value = v.fixed.tune_end;
      $('#inp-fixed-test-start').value = v.fixed.test_start;
      $('#inp-fixed-test-end').value = v.fixed.test_end;
      syncValidationUI();
    }
  } catch {
    // Use HTML defaults if config fetch fails
  }

  await runParameterSweep();
}

boot();

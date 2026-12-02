import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest, runPortfolioRotation, runSweep, sanitizeTicker } from './engine.js';

function makeBars(closes, { opens = null, highs = null, lows = null, volumes = null } = {}) {
  const start = Date.UTC(2025, 0, 2);
  return closes.map((c, i) => {
    const o = opens ? opens[i] : c;
    const h = highs ? highs[i] : Math.max(o, c) * 1.01;
    const l = lows ? lows[i] : Math.min(o, c) * 0.99;
    const v = volumes ? volumes[i] : 1_000_000;
    const time = new Date(start + i * 86400_000).toISOString().slice(0, 10);
    return { time, open: o, high: h, low: l, close: c, volume: v };
  });
}

function breakoutBars(extra) {
  const closes = [...Array(25).fill(100), 105];
  const highs = [...Array(25).fill(101), 106];
  const lows = [...Array(25).fill(99), 104];
  const volumes = [...Array(25).fill(1_000_000), 3_000_000];
  for (const [c, h, l] of extra) {
    closes.push(c);
    highs.push(h);
    lows.push(l);
    volumes.push(1_000_000);
  }
  const bars = makeBars(closes, { highs, lows, volumes });
  return { bars, startDate: bars[25].time };
}

test('sanitizeTicker validates symbols safely', () => {
  assert.equal(sanitizeTicker(' nvda '), 'NVDA');
  assert.equal(sanitizeTicker('0700.hk'), '0700.HK');
  assert.throws(() => sanitizeTicker('../etc/passwd'));
});

test('intraday TP hit and conservative SL-first conflict', () => {
  const { bars, startDate } = breakoutBars([
    [110, 112, 108],
    [118, 121, 115],
    [115, 116, 114],
  ]);
  const res = runBacktest({
    barsFull: bars,
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate,
  });
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0].exit_reason, 'take_profit');
  assert.equal(res.trades[0].days_held, 2);

  const conflict = breakoutBars([
    [108, 122, 93],
    [110, 111, 109],
  ]);
  const resC = runBacktest({
    barsFull: conflict.bars,
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate: conflict.startDate,
  });
  assert.equal(resC.trades[0].exit_reason, 'stop_loss');
});

test('trailing stop lets winners run past +15% and ATR scales targets', () => {
  const { bars, startDate } = breakoutBars([
    [116, 118, 114],
    [126, 128, 124],
    [138, 140, 136],
    [130, 135, 129],
    [125, 126, 124],
  ]);
  const res = runBacktest({
    barsFull: bars,
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate,
    execution: { enable_trailing_stop: true, trail_activation_pct: 10, trail_distance_pct: 6, cost_per_side_pct: 0 },
  });
  assert.equal(res.trades[0].exit_reason, 'trailing_stop');
  assert.ok(res.trades[0].gross_return_pct > 25);

  const atrCase = breakoutBars([
    [108, 111.5, 107],
    [109, 110, 108],
  ]);
  const resAtr = runBacktest({
    barsFull: atrCase.bars,
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate: atrCase.startDate,
    execution: { enable_atr_exits: true, atr_tp_mult: 2.5, atr_sl_mult: 1.5 },
  });
  assert.equal(resAtr.trades[0].exit_reason, 'take_profit');
  assert.equal(resAtr.trades[0].days_held, 1);
});

test('portfolio rotation with idle-cash parking beats 0% cash', () => {
  const { bars, startDate } = breakoutBars([
    [108, 110, 107],
    [121, 122, 119],
    ...Array(10).fill([115, 116, 114]),
  ]);
  const benchCloses = bars.map((_, i) => 100 + (20 * i) / (bars.length - 1));
  const benchBars = makeBars(benchCloses);

  const rCash = runPortfolioRotation({
    barsByTicker: { AAA: bars },
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate,
    maxPositions: 1,
    enableIdleCashParking: false,
    idleCashBars: benchBars,
    idleCashTicker: 'VOO',
  });
  const rParked = runPortfolioRotation({
    barsByTicker: { AAA: bars },
    strategy: 'breakout',
    params: { lookback_days: 20, volume_mult: 1.5 },
    startDate,
    maxPositions: 1,
    enableIdleCashParking: true,
    idleCashBars: benchBars,
    idleCashTicker: 'VOO',
  });
  assert.ok(rParked.metrics.total_return_pct > rCash.metrics.total_return_pct);
  assert.equal(rParked.trades[0].ticker, 'AAA');
});

test('runSweep runs fixed grid search cleanly', () => {
  const { bars } = breakoutBars([
    [110, 112, 108],
    [118, 121, 115],
    [115, 116, 114],
  ]);
  const res = runSweep({
    barsFull: bars,
    strategy: 'breakout',
    validation: {
      mode: 'fixed',
      fixed: {
        tune_start: bars[25].time,
        tune_end: bars[bars.length - 1].time,
        test_start: bars[25].time,
        test_end: bars[bars.length - 1].time,
      },
    },
  });
  assert.ok(res.grid_results.length === 30);
  assert.ok(res.best_params.lookback_days != null);
});

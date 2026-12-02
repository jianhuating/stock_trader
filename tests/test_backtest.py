from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from backend.backtest import run_backtest
from backend.config import ExecutionConfig, RankingConfig


def _make_ohlcv(
    closes: list[float],
    highs: list[float] | None = None,
    lows: list[float] | None = None,
    volumes: list[float] | None = None,
    start: str = "2025-01-02",
) -> pd.DataFrame:
    dates = pd.bdate_range(start=start, periods=len(closes))
    c = np.array(closes, dtype=float)
    h = np.array(highs, dtype=float) if highs is not None else c * 1.01
    l = np.array(lows, dtype=float) if lows is not None else c * 0.99
    v = np.array(volumes, dtype=float) if volumes is not None else np.full(len(closes), 1_000_000.0)
    return pd.DataFrame(
        {"open": c, "high": h, "low": l, "close": c, "volume": v},
        index=dates,
    )


def _breakout_warmup_then(extra_rows: list[tuple[float, float, float, float]]) -> tuple[pd.DataFrame, str]:
    """Build 25 flat warmup bars at 100.0, then a breakout trigger bar at 105.0 with 3x volume, then extra_rows (open/close, high, low, vol)."""
    closes = [100.0] * 25 + [105.0]
    highs = [101.0] * 25 + [106.0]
    lows = [99.0] * 25 + [104.0]
    vols = [1_000_000.0] * 25 + [3_000_000.0]

    for c, h, l, v in extra_rows:
        closes.append(c)
        highs.append(h)
        lows.append(l)
        vols.append(v)

    df = _make_ohlcv(closes, highs=highs, lows=lows, volumes=vols)
    trigger_date = df.index[25].strftime("%Y-%m-%d")
    return df, trigger_date


def test_take_profit_intraday_hit():
    # Entry at 105.0 -> TP at 120.75 (+15%), SL at 94.50 (-10%)
    df, start = _breakout_warmup_then(
        [
            (110.0, 112.0, 108.0, 1_000_000.0),  # day 1
            (118.0, 121.0, 115.0, 1_000_000.0),  # day 2: high >= 120.75 -> TP hit!
            (115.0, 116.0, 114.0, 1_000_000.0),  # day 3
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(take_profit_pct=15.0, stop_loss_pct=10.0, max_hold_days=30, cost_per_side_pct=0.1),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "take_profit"
    assert t["days_held"] == 2
    assert t["entry_price"] == pytest.approx(105.0)
    assert t["exit_price"] == pytest.approx(105.0 * 1.15)
    assert t["gross_return_pct"] == pytest.approx(15.0)
    # Net return after 0.1% each side: (1.15 * 0.999 / 1.001 - 1) * 100 ≈ 14.77%
    assert t["net_return_pct"] == pytest.approx(14.77, abs=0.02)
    assert res["metrics"]["tp_hit_rate_pct"] == 100.0
    assert res["metrics"]["low_confidence"] is True


def test_same_day_conflict_assumes_stop_loss_first():
    # Entry at 105.0 -> TP 120.75, SL 94.50. Day 1 touches BOTH 122.0 and 93.0.
    df, start = _breakout_warmup_then(
        [
            (108.0, 122.0, 93.0, 1_000_000.0),  # day 1: both touched -> conservative SL first
            (110.0, 111.0, 109.0, 1_000_000.0),
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(fill_mode="intraday_hl"),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "stop_loss"
    assert t["days_held"] == 1
    assert t["exit_price"] == pytest.approx(105.0 * 0.90)


def test_time_limit_exit_after_30_trading_days():
    # Entry at 105.0; next 35 bars stay flat at 107.0 (neither TP nor SL hit)
    flat_bars = [(107.0, 108.0, 106.0, 1_000_000.0)] * 35
    df, start = _breakout_warmup_then(flat_bars)
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(max_hold_days=30),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "time_limit"
    assert t["days_held"] == 30
    assert t["exit_price"] == pytest.approx(107.0)


def test_close_only_mode_ignores_intraday_wick():
    # Entry at 105.0 -> TP 120.75. Day 1 wicks to 122.0 but closes at 110.0; Day 2 closes at 121.0.
    df, start = _breakout_warmup_then(
        [
            (110.0, 122.0, 108.0, 1_000_000.0),
            (121.0, 122.0, 119.0, 1_000_000.0),
            (120.0, 121.0, 119.0, 1_000_000.0),
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(fill_mode="close_only"),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "take_profit"
    assert t["days_held"] == 2
    assert t["exit_price"] == pytest.approx(121.0)


def test_single_open_position_enforced():
    # Two consecutive breakout days: second signal while already in position must be ignored
    df, start = _breakout_warmup_then(
        [
            (110.0, 111.0, 109.0, 3_000_000.0),  # also a new high with 3x volume, should NOT open 2nd trade
            (122.0, 125.0, 120.0, 1_000_000.0),  # hits TP of first trade
            (120.0, 121.0, 119.0, 1_000_000.0),
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
    )
    assert len(res["trades"]) == 1
    assert res["trades"][0]["entry_price"] == pytest.approx(105.0)


def test_mean_reversion_requires_uptrend_above_sma200():
    # 210 bars rising steadily from 100 to 200, then sharp 8% dip (still > SMA200), then rebound +16%
    rising = np.linspace(100.0, 200.0, 210).tolist()
    dip_close = 182.0  # > SMA200 (~150), well below SMA20 (~195) -> >6% dip
    closes = rising + [dip_close, 190.0, 215.0, 215.0]
    df = _make_ohlcv(closes)
    start = df.index[210].strftime("%Y-%m-%d")

    res = run_backtest(
        df,
        strategy="mean_reversion",
        params={"rsi_threshold": 30, "dip_pct": 5.0, "require_uptrend": True},
        start_date=start,
        ranking=RankingConfig(low_confidence_threshold=5),
    )
    assert len(res["trades"]) == 1
    assert res["trades"][0]["exit_reason"] == "take_profit"
    assert res["trades"][0]["days_held"] == 2

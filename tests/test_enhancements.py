from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from backend.backtest import run_backtest
from backend.config import ExecutionConfig
from backend.portfolio import run_portfolio_rotation


def _make_df(
    closes: list[float],
    opens: list[float] | None = None,
    highs: list[float] | None = None,
    lows: list[float] | None = None,
    volumes: list[float] | None = None,
    start: str = "2025-01-02",
) -> pd.DataFrame:
    dates = pd.bdate_range(start=start, periods=len(closes))
    c = np.array(closes, dtype=float)
    o = np.array(opens, dtype=float) if opens is not None else c.copy()
    h = np.array(highs, dtype=float) if highs is not None else np.maximum(o, c) * 1.01
    l = np.array(lows, dtype=float) if lows is not None else np.minimum(o, c) * 0.99
    v = np.array(volumes, dtype=float) if volumes is not None else np.full(len(closes), 1_000_000.0)
    return pd.DataFrame({"open": o, "high": h, "low": l, "close": c, "volume": v}, index=dates)


def _breakout_df(extra: list[tuple[float, float, float]]) -> tuple[pd.DataFrame, str]:
    closes = [100.0] * 25 + [105.0]
    highs = [101.0] * 25 + [106.0]
    lows = [99.0] * 25 + [104.0]
    vols = [1_000_000.0] * 25 + [3_000_000.0]
    for c, h, l in extra:
        closes.append(c)
        highs.append(h)
        lows.append(l)
        vols.append(1_000_000.0)
    df = _make_df(closes, highs=highs, lows=lows, volumes=vols)
    return df, df.index[25].strftime("%Y-%m-%d")


def test_trailing_stop_lets_winner_run_past_15_pct():
    # Entry at 105.0. Rallies to 140.0 (+33.3%), then pulls back 6% below 140 (131.6)
    df, start = _breakout_df(
        [
            (116.0, 118.0, 114.0),  # +10.5% -> activates trailing stop
            (126.0, 128.0, 124.0),  # +20% (past fixed +15% cap!)
            (138.0, 140.0, 136.0),  # peak = 140.0 -> trail stop = 140 * 0.94 = 131.6
            (130.0, 135.0, 129.0),  # hits trailing stop at 131.6
            (125.0, 126.0, 124.0),
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(
            enable_trailing_stop=True,
            trail_activation_pct=10.0,
            trail_distance_pct=6.0,
            cost_per_side_pct=0.0,
        ),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "trailing_stop"
    assert t["exit_price"] == pytest.approx(140.0 * 0.94, rel=1e-3)
    assert t["gross_return_pct"] > 25.0  # Well above the old 15% cap!


def test_atr_volatility_scaled_exits():
    # Warmup bars have TR = 2.0 (high 101, low 99), so ATR(14) ≈ 2.0
    # Entry at 105.0 -> ATR TP (2.5x) ≈ 110.0 (+4.76%), much tighter than fixed +15% (120.75)
    df, start = _breakout_df(
        [
            (108.0, 111.5, 107.0),  # hits ATR TP (~110.5) on day 1!
            (109.0, 110.0, 108.0),
        ]
    )
    res = run_backtest(
        df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        execution=ExecutionConfig(enable_atr_exits=True, atr_tp_mult=2.5, atr_sl_mult=1.5),
    )
    assert len(res["trades"]) == 1
    t = res["trades"][0]
    assert t["exit_reason"] == "take_profit"
    assert t["days_held"] == 1
    assert t["tp_price"] < 112.0  # Scaled to ATR, not fixed 120.75


def test_stagnation_exit_cuts_flat_but_holds_winner():
    # Case A: flat at +1% on day 30 -> exits via stagnation_exit
    flat_df, start_flat = _breakout_df([(106.0, 106.5, 105.5)] * 35)
    res_flat = run_backtest(
        flat_df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start_flat,
        execution=ExecutionConfig(
            max_hold_days=30,
            enable_stagnation_exit=True,
            stagnation_min_return_pct=3.0,
        ),
    )
    assert res_flat["trades"][0]["exit_reason"] == "stagnation_exit"
    assert res_flat["trades"][0]["days_held"] == 30

    # Case B: up +8% on day 30, then hits +15% TP on day 32 -> NOT force-sold on day 30!
    winner_bars = [(113.4, 114.0, 112.5)] * 31 + [(120.0, 122.0, 119.0), (120.0, 121.0, 119.0)]
    win_df, start_win = _breakout_df(winner_bars)
    res_win = run_backtest(
        win_df,
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start_win,
        execution=ExecutionConfig(
            max_hold_days=30,
            enable_stagnation_exit=True,
            stagnation_min_return_pct=3.0,
        ),
    )
    assert res_win["trades"][0]["exit_reason"] == "take_profit"
    assert res_win["trades"][0]["days_held"] == 32


def test_bounce_confirmation_waits_for_green_reversal():
    # 210 rising bars 100 -> 200, then:
    # bar 210: red falling knife (open=190, close=182, RSI drops) -> skipped when bounce confirm ON
    # bar 211: green bounce candle (open=178, close=183, still dipped below SMA20) -> enters here!
    rising = np.linspace(100.0, 200.0, 210).tolist()
    opens = rising + [190.0, 178.0, 185.0, 215.0, 215.0]
    closes = rising + [182.0, 183.0, 195.0, 215.0, 215.0]
    df = _make_df(closes, opens=opens)
    start = df.index[210].strftime("%Y-%m-%d")

    res_no_bounce = run_backtest(
        df,
        strategy="mean_reversion",
        params={"rsi_threshold": 35, "dip_pct": 5.0, "require_uptrend": True},
        start_date=start,
        execution=ExecutionConfig(enable_bounce_confirm=False),
    )
    res_bounce = run_backtest(
        df,
        strategy="mean_reversion",
        params={"rsi_threshold": 35, "dip_pct": 5.0, "require_uptrend": True},
        start_date=start,
        execution=ExecutionConfig(enable_bounce_confirm=True),
    )
    assert res_no_bounce["trades"][0]["entry_date"] == df.index[210].strftime("%Y-%m-%d")
    assert res_bounce["trades"][0]["entry_date"] == df.index[211].strftime("%Y-%m-%d")


def test_portfolio_rotation_and_idle_cash_parking():
    # Ticker A triggers breakout and hits +15%; Benchmark ETF rises +10% steadily while cash is idle
    df_a, start = _breakout_df(
        [(108.0, 110.0, 107.0), (121.0, 122.0, 119.0)] + [(115.0, 116.0, 114.0)] * 10
    )
    n = len(df_a)
    bench_closes = np.linspace(100.0, 120.0, n).tolist()
    df_bench = _make_df(bench_closes, start="2025-01-02")

    res_cash = run_portfolio_rotation(
        {"AAA": df_a},
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        max_positions=1,
        enable_idle_cash_parking=False,
        idle_cash_df=df_bench,
        idle_cash_ticker="VOO",
    )
    res_parked = run_portfolio_rotation(
        {"AAA": df_a},
        strategy="breakout",
        params={"lookback_days": 20, "volume_mult": 1.5},
        start_date=start,
        max_positions=1,
        enable_idle_cash_parking=True,
        idle_cash_df=df_bench,
        idle_cash_ticker="VOO",
    )
    assert res_cash["metrics"]["num_trades"] == 1
    assert res_parked["metrics"]["total_return_pct"] > res_cash["metrics"]["total_return_pct"]
    assert res_parked["trades"][0]["ticker"] == "AAA"

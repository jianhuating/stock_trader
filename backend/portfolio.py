from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

from backend.backtest import (
    StrategyName,
    Trade,
    _max_drawdown_pct,
    compute_entry_levels,
    evaluate_bar_exit,
    generate_entry_signals,
)
from backend.config import ExecutionConfig, RankingConfig
from backend.indicators import compute_indicators


@dataclass
class _OpenPosition:
    ticker: str
    entry_date: str
    entry_price: float
    tp_price: float
    sl_price: float
    peak_price: float
    trailing_active: bool
    trail_offset: float
    allocated_capital: float
    days_held: int = 0


def run_portfolio_rotation(
    dfs_by_ticker: dict[str, pd.DataFrame],
    strategy: StrategyName,
    params: dict[str, Any],
    start_date: str | None = None,
    end_date: str | None = None,
    execution: ExecutionConfig | None = None,
    ranking: RankingConfig | None = None,
    max_positions: int = 2,
    enable_idle_cash_parking: bool = False,
    idle_cash_df: pd.DataFrame | None = None,
    idle_cash_ticker: str = "VOO",
) -> dict[str, Any]:
    """Simulate multi-ticker watchlist rotation with optional idle-cash ETF parking."""
    exec_cfg = execution or ExecutionConfig()
    rank_cfg = ranking or RankingConfig()
    max_slots = max(1, int(max_positions))
    lookback = int(params.get("lookback_days", 20))
    cost = exec_cfg.cost_per_side_pct / 100.0

    # Precompute indicators on full history before slicing
    windows: dict[str, pd.DataFrame] = {}
    signals_map: dict[str, pd.Series] = {}
    all_dates_set: set[pd.Timestamp] = set()

    for sym, df_full in dfs_by_ticker.items():
        df_ind = compute_indicators(df_full, lookback_days=lookback)
        w = df_ind
        if start_date:
            w = w.loc[w.index >= pd.Timestamp(start_date)]
        if end_date:
            w = w.loc[w.index <= pd.Timestamp(end_date)]
        if w.empty:
            continue
        windows[sym] = w
        signals_map[sym] = generate_entry_signals(
            w, strategy, params, enable_bounce_confirm=exec_cfg.enable_bounce_confirm
        )
        all_dates_set.update(w.index)

    if not all_dates_set:
        return {
            "trades": [],
            "equity_curve": [],
            "metrics": {
                "num_trades": 0,
                "low_confidence": True,
                "tp_hits": 0,
                "tp_hit_rate_pct": 0.0,
                "win_rate_pct": 0.0,
                "avg_days_held": 0.0,
                "avg_days_to_tp": None,
                "avg_return_pct": 0.0,
                "return_per_day_held": 0.0,
                "total_return_pct": 0.0,
                "max_drawdown_pct": 0.0,
                "time_in_market_pct": 0.0,
                "buy_and_hold_return_pct": 0.0,
                "buy_and_hold_max_drawdown_pct": 0.0,
                "benchmark_ticker": idle_cash_ticker,
            },
        }

    dates = sorted(all_dates_set)

    # Prepare benchmark / idle-cash daily return series
    bench_series: pd.Series | None = None
    if idle_cash_df is not None and not idle_cash_df.empty:
        bw = idle_cash_df
        if start_date:
            bw = bw.loc[bw.index >= pd.Timestamp(start_date)]
        if end_date:
            bw = bw.loc[bw.index <= pd.Timestamp(end_date)]
        if not bw.empty:
            bench_series = bw["close"].reindex(dates).ffill().bfill()

    if bench_series is None:
        # Fall back to equal-weight average of watchlist normalized closes
        norm_cols = [w["close"].reindex(dates).ffill().bfill() for w in windows.values()]
        norm_cols = [s / s.iloc[0] for s in norm_cols if len(s) > 0 and s.iloc[0] > 0]
        bench_series = pd.concat(norm_cols, axis=1).mean(axis=1)
        bench_label = "Equal-Wt Watchlist"
    else:
        bench_label = idle_cash_ticker.upper()

    bench_returns = bench_series.pct_change().fillna(0.0)
    bench_norm = bench_series / bench_series.iloc[0]

    cash = 1.0
    open_positions: dict[str, _OpenPosition] = {}
    trades: list[Trade] = []
    equity_curve: list[dict[str, Any]] = []
    slot_days_invested = 0
    total_slot_days = len(dates) * max_slots
    n_dates = len(dates)

    for idx, dt in enumerate(dates):
        is_last_bar = idx == n_dates - 1
        dt_str = dt.strftime("%Y-%m-%d")

        # 1. Idle cash parking return
        if enable_idle_cash_parking and cash > 0 and idx > 0:
            r_bench = float(bench_returns.iloc[idx])
            if np.isfinite(r_bench):
                cash *= 1.0 + r_bench

        # 2. Evaluate exits for open positions
        to_close: list[str] = []
        for sym, pos in open_positions.items():
            w = windows[sym]
            if dt not in w.index:
                continue
            row = w.loc[dt]
            pos.days_held += 1

            exit_reason, exit_price, pos.peak_price, pos.trailing_active = evaluate_bar_exit(
                high=float(row["high"]),
                low=float(row["low"]),
                close=float(row["close"]),
                entry_price=pos.entry_price,
                tp_price=pos.tp_price,
                sl_price=pos.sl_price,
                peak_price=pos.peak_price,
                trailing_active=pos.trailing_active,
                trail_offset=pos.trail_offset,
                days_held=pos.days_held,
                is_last_bar=is_last_bar,
                exec_cfg=exec_cfg,
            )

            if exit_reason is not None and exit_price is not None:
                gross_ret = (exit_price / pos.entry_price - 1.0) * 100.0
                net_factor = (exit_price * (1.0 - cost)) / (pos.entry_price * (1.0 + cost))
                net_ret = (net_factor - 1.0) * 100.0
                cash += pos.allocated_capital * net_factor

                trades.append(
                    Trade(
                        ticker=sym,
                        entry_date=pos.entry_date,
                        exit_date=dt_str,
                        entry_price=round(pos.entry_price, 4),
                        exit_price=round(exit_price, 4),
                        tp_price=round(pos.tp_price, 4),
                        sl_price=round(pos.sl_price, 4),
                        days_held=pos.days_held,
                        gross_return_pct=round(gross_ret, 2),
                        net_return_pct=round(net_ret, 2),
                        exit_reason=exit_reason,
                    )
                )
                to_close.append(sym)

        for sym in to_close:
            del open_positions[sym]

        # 3. Scan for new entries if free slots remain
        free_slots = max_slots - len(open_positions)
        if free_slots > 0 and not is_last_bar and cash > 0:
            candidates: list[tuple[float, str, pd.Series]] = []
            for sym, w in windows.items():
                if sym in open_positions or dt not in w.index:
                    continue
                if bool(signals_map[sym].loc[dt]):
                    row = w.loc[dt]
                    if strategy == "breakout":
                        vol_sma = float(row["vol_sma_20"]) if pd.notna(row["vol_sma_20"]) else 1.0
                        score = float(row["volume"]) / max(vol_sma, 1.0)
                    else:
                        # Lower RSI = stronger dip signal -> negate so higher score wins
                        rsi = float(row["rsi_14"]) if pd.notna(row["rsi_14"]) else 50.0
                        score = -rsi
                    candidates.append((score, sym, row))

            candidates.sort(key=lambda x: x[0], reverse=True)
            chosen = candidates[:free_slots]
            if chosen:
                alloc_each = cash / free_slots
                for _, sym, row in chosen:
                    entry_price = float(row["close"])
                    atr_val = float(row["atr_14"]) if pd.notna(row["atr_14"]) else np.nan
                    tp_price, sl_price, trail_offset = compute_entry_levels(
                        entry_price, atr_val, exec_cfg
                    )
                    cash -= alloc_each
                    open_positions[sym] = _OpenPosition(
                        ticker=sym,
                        entry_date=dt_str,
                        entry_price=entry_price,
                        tp_price=tp_price,
                        sl_price=sl_price,
                        peak_price=entry_price,
                        trailing_active=False,
                        trail_offset=trail_offset,
                        allocated_capital=alloc_each,
                    )

        # 4. Mark-to-market portfolio equity
        invested_val = 0.0
        for sym, pos in open_positions.items():
            w = windows[sym]
            if dt in w.index:
                c = float(w.loc[dt, "close"])
            else:
                prior = w.loc[:dt, "close"]
                c = float(prior.iloc[-1]) if not prior.empty else pos.entry_price
            invested_val += pos.allocated_capital * ((c * (1.0 - cost)) / (pos.entry_price * (1.0 + cost)))

        slot_days_invested += len(open_positions)
        total_eq = cash + invested_val
        equity_curve.append(
            {
                "time": dt_str,
                "strategy_equity": round(total_eq, 5),
                "bh_equity": round(float(bench_norm.iloc[idx]), 5),
            }
        )

    # Summarize portfolio metrics
    num_trades = len(trades)
    eq_vals = np.array([pt["strategy_equity"] for pt in equity_curve], dtype=float)
    bh_vals = np.array([pt["bh_equity"] for pt in equity_curve], dtype=float)
    total_ret_pct = float((eq_vals[-1] - 1.0) * 100.0) if len(eq_vals) else 0.0
    bh_ret_pct = float((bh_vals[-1] - 1.0) * 100.0) if len(bh_vals) else 0.0
    max_dd = _max_drawdown_pct(eq_vals)
    bh_max_dd = _max_drawdown_pct(bh_vals)
    time_in_market = (slot_days_invested / total_slot_days * 100.0) if total_slot_days > 0 else 0.0

    if num_trades > 0:
        rets = np.array([t.net_return_pct for t in trades], dtype=float)
        days = np.array([t.days_held for t in trades], dtype=float)
        tp_trades = [
            t
            for t in trades
            if t.exit_reason == "take_profit"
            or (t.exit_reason == "trailing_stop" and t.gross_return_pct >= exec_cfg.take_profit_pct)
        ]
        avg_days = float(days.mean())
        avg_ret = float(rets.mean())
        rpd = avg_ret / avg_days if avg_days > 0 else 0.0
        tp_hit_rate = (len(tp_trades) / num_trades) * 100.0
        win_rate = float((rets > 0).mean() * 100.0)
        avg_days_to_tp = round(float(np.mean([t.days_held for t in tp_trades])), 2) if tp_trades else None
    else:
        tp_trades = []
        avg_days = 0.0
        avg_ret = 0.0
        rpd = 0.0
        tp_hit_rate = 0.0
        win_rate = 0.0
        avg_days_to_tp = None

    return {
        "trades": [t.to_dict() for t in trades],
        "equity_curve": equity_curve,
        "metrics": {
            "num_trades": num_trades,
            "low_confidence": num_trades < rank_cfg.low_confidence_threshold,
            "tp_hits": len(tp_trades),
            "tp_hit_rate_pct": round(tp_hit_rate, 2),
            "win_rate_pct": round(win_rate, 2),
            "avg_days_held": round(avg_days, 2),
            "avg_days_to_tp": avg_days_to_tp,
            "avg_return_pct": round(avg_ret, 2),
            "return_per_day_held": round(rpd, 4),
            "total_return_pct": round(total_ret_pct, 2),
            "max_drawdown_pct": round(max_dd, 2),
            "time_in_market_pct": round(time_in_market, 1),
            "buy_and_hold_return_pct": round(bh_ret_pct, 2),
            "buy_and_hold_max_drawdown_pct": round(bh_max_dd, 2),
            "benchmark_ticker": bench_label,
        },
    }

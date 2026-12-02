from __future__ import annotations

from itertools import product
from typing import Any

import numpy as np
import pandas as pd

from backend.backtest import StrategyName, run_backtest
from backend.config import ExecutionConfig, RankingConfig, ValidationConfig, load_config
from backend.indicators import compute_indicators
from backend.splitters import SplitFold, build_splitter


def _default_grid(strategy: StrategyName) -> tuple[str, list[Any], str, list[Any]]:
    cfg = load_config()
    strat_cfg = cfg.strategies.get(strategy, {})
    grid = strat_cfg.get("grid", {})
    if strategy == "breakout":
        return (
            "lookback_days",
            grid.get("lookback_days", [10, 15, 20, 30, 40, 55]),
            "volume_mult",
            grid.get("volume_mult", [1.0, 1.2, 1.5, 1.8, 2.0]),
        )
    if strategy == "mean_reversion":
        return (
            "rsi_threshold",
            grid.get("rsi_threshold", [25, 30, 35, 40, 45]),
            "dip_pct",
            grid.get("dip_pct", [3.0, 5.0, 7.0, 10.0]),
        )
    raise ValueError(f"Unknown strategy: {strategy}")


def _rank_rows(rows: list[dict[str, Any]], ranking: RankingConfig) -> list[dict[str, Any]]:
    metric = ranking.metric
    min_trades = ranking.min_trades

    def sort_key(r: dict[str, Any]) -> tuple[int, float, float]:
        eligible = 1 if r["metrics"]["num_trades"] >= min_trades else 0
        primary = float(r["metrics"].get(metric, 0.0))
        secondary = float(r["metrics"].get("tp_hit_rate_pct", 0.0))
        return (eligible, primary, secondary)

    return sorted(rows, key=sort_key, reverse=True)


def _sweep_single_window(
    df_full: pd.DataFrame,
    strategy: StrategyName,
    start_date: str,
    end_date: str,
    execution: ExecutionConfig,
    ranking: RankingConfig,
    extra_params: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    x_name, x_vals, y_name, y_vals = _default_grid(strategy)
    base_extra = dict(extra_params or {})

    # Cache indicator frames by lookback_days so grid search is fast
    ind_cache: dict[int, pd.DataFrame] = {}
    if strategy == "mean_reversion":
        ind_cache[20] = compute_indicators(df_full, lookback_days=20)
    else:
        for lb in x_vals:
            ind_cache[int(lb)] = compute_indicators(df_full, lookback_days=int(lb))

    rows: list[dict[str, Any]] = []
    for xv, yv in product(x_vals, y_vals):
        params = {**base_extra, x_name: xv, y_name: yv}
        pre = ind_cache[int(xv)] if strategy == "breakout" else ind_cache[20]
        res = run_backtest(
            df_full=df_full,
            strategy=strategy,
            params=params,
            start_date=start_date,
            end_date=end_date,
            execution=execution,
            ranking=ranking,
            precomputed_df=pre,
        )
        rows.append(
            {
                "params": params,
                "x_name": x_name,
                "x_val": xv,
                "y_name": y_name,
                "y_val": yv,
                "metrics": res["metrics"],
                "eligible": res["metrics"]["num_trades"] >= ranking.min_trades,
            }
        )

    ranked = _rank_rows(rows, ranking)
    best = ranked[0]
    axes = {"x_name": x_name, "x_vals": x_vals, "y_name": y_name, "y_vals": y_vals}
    return ranked, {"best": best, "axes": axes}


def run_sweep(
    df_full: pd.DataFrame,
    strategy: StrategyName,
    validation: ValidationConfig,
    execution: ExecutionConfig,
    ranking: RankingConfig,
    extra_params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run grid search according to the configured Splitter (fixed, train_val_test, walk_forward)."""
    splitter = build_splitter(validation)
    folds: list[SplitFold] = splitter.split()
    if not folds:
        raise ValueError("Validation configuration produced 0 split folds")

    if validation.mode in ("fixed", "train_val_test"):
        fold = folds[0]
        ranked, info = _sweep_single_window(
            df_full,
            strategy,
            fold.tune.start,
            fold.tune.end,
            execution,
            ranking,
            extra_params=extra_params,
        )
        best_params = info["best"]["params"]

        tune_res = run_backtest(
            df_full,
            strategy,
            best_params,
            fold.tune.start,
            fold.tune.end,
            execution,
            ranking,
            include_equity_curve=True,
        )
        val_res = None
        if fold.val is not None:
            val_res = run_backtest(
                df_full,
                strategy,
                best_params,
                fold.val.start,
                fold.val.end,
                execution,
                ranking,
                include_equity_curve=True,
            )
        test_res = run_backtest(
            df_full,
            strategy,
            best_params,
            fold.test.start,
            fold.test.end,
            execution,
            ranking,
            include_equity_curve=True,
        )

        return {
            "mode": validation.mode,
            "strategy": strategy,
            "folds": [f.to_dict() for f in folds],
            "axes": info["axes"],
            "grid_results": ranked,
            "best_params": best_params,
            "tune": {"range": fold.tune.to_dict(), **tune_res},
            "val": ({"range": fold.val.to_dict(), **val_res} if fold.val and val_res else None),
            "test": {"range": fold.test.to_dict(), **test_res},
        }

    # Walk-forward: tune on each fold's tune window, evaluate out-of-sample on its test window
    fold_results: list[dict[str, Any]] = []
    all_oos_trades: list[dict[str, Any]] = []
    last_ranked: list[dict[str, Any]] = []
    last_axes: dict[str, Any] = {}

    for fold in folds:
        ranked, info = _sweep_single_window(
            df_full,
            strategy,
            fold.tune.start,
            fold.tune.end,
            execution,
            ranking,
            extra_params=extra_params,
        )
        best_params = info["best"]["params"]
        oos_res = run_backtest(
            df_full,
            strategy,
            best_params,
            fold.test.start,
            fold.test.end,
            execution,
            ranking,
            include_equity_curve=True,
        )
        all_oos_trades.extend(oos_res["trades"])
        fold_results.append(
            {
                "fold": fold.to_dict(),
                "best_params": best_params,
                "tune_metrics": info["best"]["metrics"],
                "test_metrics": oos_res["metrics"],
                "test_trades": oos_res["trades"],
            }
        )
        last_ranked = ranked
        last_axes = info["axes"]

    # Aggregate OOS metrics across all walk-forward test folds
    num_oos = len(all_oos_trades)
    if num_oos > 0:
        rets = np.array([t["net_return_pct"] for t in all_oos_trades], dtype=float)
        days = np.array([t["days_held"] for t in all_oos_trades], dtype=float)
        tp_trades = [t for t in all_oos_trades if t["exit_reason"] == "take_profit"]
        avg_days = float(days.mean())
        avg_ret = float(rets.mean())
        agg_oos_metrics = {
            "num_trades": num_oos,
            "low_confidence": num_oos < ranking.low_confidence_threshold,
            "tp_hits": len(tp_trades),
            "tp_hit_rate_pct": round((len(tp_trades) / num_oos) * 100.0, 2),
            "win_rate_pct": round(float((rets > 0).mean() * 100.0), 2),
            "avg_days_held": round(avg_days, 2),
            "avg_days_to_tp": (
                round(float(np.mean([t["days_held"] for t in tp_trades])), 2) if tp_trades else None
            ),
            "avg_return_pct": round(avg_ret, 2),
            "return_per_day_held": round(avg_ret / avg_days, 4) if avg_days > 0 else 0.0,
            "total_return_pct": round(float((np.prod(1.0 + rets / 100.0) - 1.0) * 100.0), 2),
            "max_drawdown_pct": 0.0,
            "buy_and_hold_return_pct": 0.0,
            "buy_and_hold_max_drawdown_pct": 0.0,
        }
    else:
        agg_oos_metrics = {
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
            "buy_and_hold_return_pct": 0.0,
            "buy_and_hold_max_drawdown_pct": 0.0,
        }

    return {
        "mode": validation.mode,
        "strategy": strategy,
        "folds": [f.to_dict() for f in folds],
        "axes": last_axes,
        "grid_results": last_ranked,
        "best_params": fold_results[-1]["best_params"],
        "walk_forward_folds": fold_results,
        "test": {
            "range": {
                "label": "walk_forward_oos",
                "start": folds[0].test.start,
                "end": folds[-1].test.end,
            },
            "trades": all_oos_trades,
            "metrics": agg_oos_metrics,
            "equity_curve": [],
        },
        "tune": {
            "range": fold_results[-1]["fold"]["tune"],
            "trades": [],
            "metrics": fold_results[-1]["tune_metrics"],
            "equity_curve": [],
        },
        "val": None,
    }

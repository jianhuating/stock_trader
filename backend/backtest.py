from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, Literal

import numpy as np
import pandas as pd

from backend.config import ExecutionConfig, RankingConfig
from backend.indicators import compute_indicators

StrategyName = Literal["breakout", "mean_reversion"]
ExitReason = Literal[
    "take_profit",
    "trailing_stop",
    "stop_loss",
    "time_limit",
    "stagnation_exit",
    "end_of_period",
]


@dataclass
class Trade:
    entry_date: str
    exit_date: str
    entry_price: float
    exit_price: float
    tp_price: float
    sl_price: float
    days_held: int
    gross_return_pct: float
    net_return_pct: float
    exit_reason: ExitReason
    ticker: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def generate_entry_signals(
    df_ind: pd.DataFrame,
    strategy: StrategyName,
    params: dict[str, Any],
    enable_bounce_confirm: bool = False,
) -> pd.Series:
    """Return a boolean Series indexed like df_ind marking EOD entry signals."""
    if strategy == "breakout":
        volume_mult = float(params.get("volume_mult", 1.5))
        cond_price = df_ind["close"] > df_ind["prior_high"]
        cond_vol = df_ind["volume"] > (volume_mult * df_ind["vol_sma_20"])
        return (cond_price & cond_vol).fillna(False)

    if strategy == "mean_reversion":
        rsi_threshold = float(params.get("rsi_threshold", 35.0))
        dip_pct = float(params.get("dip_pct", 5.0))
        require_uptrend = bool(params.get("require_uptrend", True))

        cond = (df_ind["rsi_14"] < rsi_threshold) | (df_ind["dip_from_sma20_pct"] >= dip_pct)
        if require_uptrend:
            cond = cond & (df_ind["close"] > df_ind["sma_200"])
        if enable_bounce_confirm:
            green_candle = df_ind["close"] > df_ind["open"]
            rsi_turning_up = df_ind["rsi_14"] > df_ind["rsi_14_prev"]
            cond = cond & (green_candle | rsi_turning_up)
        return cond.fillna(False)

    raise ValueError(f"Unknown strategy: {strategy}")


def compute_entry_levels(
    entry_price: float, atr_val: float, exec_cfg: ExecutionConfig
) -> tuple[float, float, float]:
    """Return (tp_price, sl_price, trail_offset_price) for a new entry."""
    use_atr = exec_cfg.enable_atr_exits and np.isfinite(atr_val) and atr_val > 0
    if use_atr:
        tp_price = entry_price + exec_cfg.atr_tp_mult * atr_val
        sl_price = max(0.01, entry_price - exec_cfg.atr_sl_mult * atr_val)
        trail_offset = exec_cfg.atr_sl_mult * atr_val
    else:
        tp_price = entry_price * (1.0 + exec_cfg.take_profit_pct / 100.0)
        sl_price = entry_price * (1.0 - exec_cfg.stop_loss_pct / 100.0)
        trail_offset = entry_price * (exec_cfg.trail_distance_pct / 100.0)
    return tp_price, sl_price, trail_offset


def evaluate_bar_exit(
    *,
    high: float,
    low: float,
    close: float,
    entry_price: float,
    tp_price: float,
    sl_price: float,
    peak_price: float,
    trailing_active: bool,
    trail_offset: float,
    days_held: int,
    is_last_bar: bool,
    exec_cfg: ExecutionConfig,
) -> tuple[ExitReason | None, float | None, float, bool]:
    """Evaluate exit rules on a single bar. Returns (reason, exit_price, new_peak, new_trailing_active)."""
    intraday = exec_cfg.fill_mode == "intraday_hl"
    ref_high = high if intraday else close
    ref_low = low if intraday else close

    new_peak = max(peak_price, ref_high)
    new_trailing_active = trailing_active
    if exec_cfg.enable_trailing_stop and not new_trailing_active:
        activation_price = entry_price * (1.0 + exec_cfg.trail_activation_pct / 100.0)
        if ref_high >= activation_price:
            new_trailing_active = True

    # Effective stop price: when trailing is active, trail below peak_price (never lower than initial SL)
    active_stop = sl_price
    stop_reason: ExitReason = "stop_loss"
    if new_trailing_active:
        if exec_cfg.enable_atr_exits:
            trail_stop = new_peak - trail_offset
        else:
            trail_stop = new_peak * (1.0 - exec_cfg.trail_distance_pct / 100.0)
        if trail_stop > active_stop:
            active_stop = trail_stop
            stop_reason = "trailing_stop"

    exit_reason: ExitReason | None = None
    exit_price: float | None = None

    # 1. Conservative stop check first (SL or Trailing Stop)
    if ref_low <= active_stop:
        exit_reason = stop_reason
        exit_price = active_stop if intraday else close
    # 2. Take-profit cap (bypassed when trailing stop is ON so winners can run)
    elif (not exec_cfg.enable_trailing_stop) and (ref_high >= tp_price):
        exit_reason = "take_profit"
        exit_price = tp_price if intraday else close
    # 3. Time limit / Stagnation exit
    elif days_held >= exec_cfg.max_hold_days:
        if exec_cfg.enable_stagnation_exit:
            cur_ret_pct = (close / entry_price - 1.0) * 100.0
            if cur_ret_pct < exec_cfg.stagnation_min_return_pct:
                exit_reason = "stagnation_exit"
                exit_price = close
            elif not new_trailing_active:
                # Winner past max_hold_days: protect gains with a trailing stop from here
                new_trailing_active = True
        else:
            exit_reason = "time_limit"
            exit_price = close

    if exit_reason is None and is_last_bar:
        exit_reason = "end_of_period"
        exit_price = close

    return exit_reason, exit_price, new_peak, new_trailing_active


def _max_drawdown_pct(equity: np.ndarray) -> float:
    if len(equity) == 0:
        return 0.0
    running_max = np.maximum.accumulate(equity)
    dd = (equity / running_max - 1.0) * 100.0
    return float(abs(dd.min()))


def summarize_trades(
    trades: list[Trade],
    window_df: pd.DataFrame,
    ranking: RankingConfig,
    equity_curve: list[dict[str, Any]] | None = None,
    target_pct: float = 15.0,
) -> dict[str, Any]:
    num_trades = len(trades)
    low_confidence = num_trades < ranking.low_confidence_threshold

    if len(window_df) >= 2:
        closes = window_df["close"].to_numpy(dtype=float)
        bh_return_pct = float((closes[-1] / closes[0] - 1.0) * 100.0)
        bh_max_dd_pct = _max_drawdown_pct(closes / closes[0])
    else:
        bh_return_pct = 0.0
        bh_max_dd_pct = 0.0

    if num_trades == 0:
        return {
            "num_trades": 0,
            "low_confidence": True,
            "tp_hits": 0,
            "sl_hits": 0,
            "time_exits": 0,
            "eop_exits": 0,
            "tp_hit_rate_pct": 0.0,
            "win_rate_pct": 0.0,
            "avg_days_held": 0.0,
            "avg_days_to_tp": None,
            "avg_return_pct": 0.0,
            "return_per_day_held": 0.0,
            "total_return_pct": 0.0,
            "max_drawdown_pct": 0.0,
            "buy_and_hold_return_pct": round(bh_return_pct, 2),
            "buy_and_hold_max_drawdown_pct": round(bh_max_dd_pct, 2),
        }

    net_returns = np.array([t.net_return_pct for t in trades], dtype=float)
    days_held = np.array([t.days_held for t in trades], dtype=float)
    # Count trades that hit TP OR achieved >= target_pct via trailing stop
    tp_trades = [
        t
        for t in trades
        if t.exit_reason == "take_profit"
        or (t.exit_reason == "trailing_stop" and t.gross_return_pct >= target_pct)
    ]
    sl_trades = [t for t in trades if t.exit_reason == "stop_loss"]
    time_trades = [t for t in trades if t.exit_reason in ("time_limit", "stagnation_exit")]
    eop_trades = [t for t in trades if t.exit_reason == "end_of_period"]

    avg_days = float(days_held.mean())
    avg_ret = float(net_returns.mean())
    ret_per_day = (avg_ret / avg_days) if avg_days > 0 else 0.0
    total_ret = float((np.prod(1.0 + net_returns / 100.0) - 1.0) * 100.0)

    if equity_curve:
        eq_vals = np.array([pt["strategy_equity"] for pt in equity_curve], dtype=float)
        max_dd = _max_drawdown_pct(eq_vals)
    else:
        trade_eq = np.concatenate(([1.0], np.cumprod(1.0 + net_returns / 100.0)))
        max_dd = _max_drawdown_pct(trade_eq)

    return {
        "num_trades": num_trades,
        "low_confidence": low_confidence,
        "tp_hits": len(tp_trades),
        "sl_hits": len(sl_trades),
        "time_exits": len(time_trades),
        "eop_exits": len(eop_trades),
        "tp_hit_rate_pct": round((len(tp_trades) / num_trades) * 100.0, 2),
        "win_rate_pct": round(float((net_returns > 0).mean() * 100.0), 2),
        "avg_days_held": round(avg_days, 2),
        "avg_days_to_tp": (
            round(float(np.mean([t.days_held for t in tp_trades])), 2) if tp_trades else None
        ),
        "avg_return_pct": round(avg_ret, 2),
        "return_per_day_held": round(ret_per_day, 4),
        "total_return_pct": round(total_ret, 2),
        "max_drawdown_pct": round(max_dd, 2),
        "buy_and_hold_return_pct": round(bh_return_pct, 2),
        "buy_and_hold_max_drawdown_pct": round(bh_max_dd_pct, 2),
    }


def run_backtest(
    df_full: pd.DataFrame,
    strategy: StrategyName,
    params: dict[str, Any],
    start_date: str | None = None,
    end_date: str | None = None,
    execution: ExecutionConfig | None = None,
    ranking: RankingConfig | None = None,
    precomputed_df: pd.DataFrame | None = None,
    include_equity_curve: bool = False,
) -> dict[str, Any]:
    """Run a single-position-per-stock backtest over [start_date, end_date]."""
    exec_cfg = execution or ExecutionConfig()
    rank_cfg = ranking or RankingConfig()

    if precomputed_df is not None:
        df_ind = precomputed_df
    else:
        lookback = int(params.get("lookback_days", 20))
        df_ind = compute_indicators(df_full, lookback_days=lookback)

    window = df_ind
    if start_date:
        window = window.loc[window.index >= pd.Timestamp(start_date)]
    if end_date:
        window = window.loc[window.index <= pd.Timestamp(end_date)]

    if window.empty:
        return {
            "trades": [],
            "metrics": summarize_trades([], window, rank_cfg, target_pct=exec_cfg.take_profit_pct),
            "equity_curve": [],
        }

    signals = generate_entry_signals(
        window, strategy, params, enable_bounce_confirm=exec_cfg.enable_bounce_confirm
    ).to_numpy(dtype=bool)
    dates = window.index
    highs = window["high"].to_numpy(dtype=float)
    lows = window["low"].to_numpy(dtype=float)
    closes = window["close"].to_numpy(dtype=float)
    atrs = window["atr_14"].to_numpy(dtype=float)

    cost = exec_cfg.cost_per_side_pct / 100.0

    trades: list[Trade] = []
    in_position = False
    entry_idx = -1
    entry_price = 0.0
    tp_price = 0.0
    sl_price = 0.0
    peak_price = 0.0
    trailing_active = False
    trail_offset = 0.0

    realized_equity = 1.0
    equity_curve: list[dict[str, Any]] = []
    first_close = closes[0]

    n = len(window)
    for i in range(n):
        if in_position:
            days_held = i - entry_idx
            exit_reason, exit_price, peak_price, trailing_active = evaluate_bar_exit(
                high=highs[i],
                low=lows[i],
                close=closes[i],
                entry_price=entry_price,
                tp_price=tp_price,
                sl_price=sl_price,
                peak_price=peak_price,
                trailing_active=trailing_active,
                trail_offset=trail_offset,
                days_held=days_held,
                is_last_bar=(i == n - 1),
                exec_cfg=exec_cfg,
            )

            if exit_reason is not None and exit_price is not None:
                gross_ret = (exit_price / entry_price - 1.0) * 100.0
                net_factor = (exit_price * (1.0 - cost)) / (entry_price * (1.0 + cost))
                net_ret = (net_factor - 1.0) * 100.0
                realized_equity *= net_factor

                trades.append(
                    Trade(
                        entry_date=dates[entry_idx].strftime("%Y-%m-%d"),
                        exit_date=dates[i].strftime("%Y-%m-%d"),
                        entry_price=round(entry_price, 4),
                        exit_price=round(exit_price, 4),
                        tp_price=round(tp_price, 4),
                        sl_price=round(sl_price, 4),
                        days_held=days_held,
                        gross_return_pct=round(gross_ret, 2),
                        net_return_pct=round(net_ret, 2),
                        exit_reason=exit_reason,
                    )
                )
                in_position = False

            if include_equity_curve:
                if in_position:
                    mtm = realized_equity * ((closes[i] * (1.0 - cost)) / (entry_price * (1.0 + cost)))
                else:
                    mtm = realized_equity
                equity_curve.append(
                    {
                        "time": dates[i].strftime("%Y-%m-%d"),
                        "strategy_equity": round(mtm, 5),
                        "bh_equity": round(closes[i] / first_close, 5),
                    }
                )
            continue

        # Not in position: check for entry (do not open a new trade on the very last bar)
        if signals[i] and i < n - 1:
            in_position = True
            entry_idx = i
            entry_price = closes[i]
            tp_price, sl_price, trail_offset = compute_entry_levels(entry_price, atrs[i], exec_cfg)
            peak_price = entry_price
            trailing_active = False

        if include_equity_curve:
            equity_curve.append(
                {
                    "time": dates[i].strftime("%Y-%m-%d"),
                    "strategy_equity": round(realized_equity, 5),
                    "bh_equity": round(closes[i] / first_close, 5),
                }
            )

    metrics = summarize_trades(
        trades,
        window,
        rank_cfg,
        equity_curve if include_equity_curve else None,
        target_pct=exec_cfg.take_profit_pct,
    )
    return {
        "trades": [t.to_dict() for t in trades],
        "metrics": metrics,
        "equity_curve": equity_curve if include_equity_curve else [],
    }

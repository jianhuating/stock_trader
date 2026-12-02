from __future__ import annotations

import numpy as np
import pandas as pd


def compute_rsi(close: pd.Series, period: int = 14) -> pd.Series:
    """Wilder's Relative Strength Index (RSI)."""
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)

    avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    # When avg_loss == 0 and avg_gain > 0, RSI is 100; when both 0, 50
    rsi = rsi.where(avg_loss != 0.0, np.where(avg_gain > 0.0, 100.0, 50.0))
    return rsi


def compute_atr(df: pd.DataFrame, period: int = 14) -> pd.Series:
    """Wilder's Average True Range (ATR)."""
    high = df["high"]
    low = df["low"]
    prev_close = df["close"].shift(1)
    tr = pd.concat(
        [
            high - low,
            (high - prev_close).abs(),
            (low - prev_close).abs(),
        ],
        axis=1,
    ).max(axis=1)
    return tr.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()


def compute_indicators(df: pd.DataFrame, lookback_days: int = 20) -> pd.DataFrame:
    """Compute indicators on full price history prior to date slicing (no look-ahead)."""
    out = df.copy()
    close = out["close"]
    volume = out["volume"]

    # Strictly prior N-day closing high and prior 20-day average volume
    out["prior_high"] = close.shift(1).rolling(window=lookback_days, min_periods=lookback_days).max()
    out["vol_sma_20"] = volume.shift(1).rolling(window=20, min_periods=20).mean()

    out["sma_20"] = close.rolling(window=20, min_periods=20).mean()
    out["sma_200"] = close.rolling(window=200, min_periods=200).mean()
    out["rsi_14"] = compute_rsi(close, period=14)
    out["rsi_14_prev"] = out["rsi_14"].shift(1)
    out["atr_14"] = compute_atr(out, period=14)
    out["dip_from_sma20_pct"] = ((out["sma_20"] - close) / out["sma_20"]) * 100.0

    return out

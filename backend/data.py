from __future__ import annotations

import re
from datetime import datetime, timedelta
from pathlib import Path

import pandas as pd
import yfinance as yf

from backend.config import ROOT_DIR, load_config

_VALID_TICKER_RE = re.compile(r"^[A-Z0-9.\-^=]{1,20}$")


def sanitize_ticker(ticker: str) -> str:
    symbol = ticker.upper().strip()
    if not _VALID_TICKER_RE.match(symbol):
        raise ValueError(
            f"Invalid ticker '{ticker}'. Use 1–20 characters (letters, digits, '.', '-', '^', '=')."
        )
    return symbol


def _cache_path(ticker: str, cache_dir: str) -> Path:
    directory = ROOT_DIR / cache_dir
    directory.mkdir(parents=True, exist_ok=True)
    safe_name = sanitize_ticker(ticker)
    return directory / f"{safe_name}.parquet"


def list_cached_tickers() -> list[str]:
    cfg = load_config()
    directory = ROOT_DIR / cfg.data.cache_dir
    if not directory.is_dir():
        return []
    return sorted(p.stem.upper() for p in directory.glob("*.parquet"))


def delete_cached_ticker(ticker: str) -> bool:
    cfg = load_config()
    path = _cache_path(ticker, cfg.data.cache_dir)
    if path.exists():
        path.unlink()
        return True
    return False


def normalize_ohlcv(df: pd.DataFrame) -> pd.DataFrame:
    if df.empty:
        raise ValueError("Empty OHLCV DataFrame returned")

    out = df.copy()
    if isinstance(out.columns, pd.MultiIndex):
        out.columns = [c[0] for c in out.columns]

    out.columns = [str(c).strip().lower() for c in out.columns]
    required = ["open", "high", "low", "close", "volume"]
    missing = [col for col in required if col not in out.columns]
    if missing:
        raise ValueError(f"Missing required OHLCV columns: {missing}")

    out = out[required].copy()
    idx = pd.to_datetime(out.index)
    if idx.tz is not None:
        idx = idx.tz_localize(None)
    out.index = idx.normalize()
    out.index.name = "date"
    out = out[~out.index.duplicated(keep="last")].sort_index()
    out = out.dropna(subset=["open", "high", "low", "close"])
    return out


def fetch_stock_data(ticker: str, refresh: bool = False) -> pd.DataFrame:
    """Download ~10+ years of daily OHLCV via yfinance and cache to parquet."""
    cfg = load_config()
    symbol = sanitize_ticker(ticker)
    path = _cache_path(symbol, cfg.data.cache_dir)

    if path.exists() and not refresh:
        cached = pd.read_parquet(path)
        return normalize_ohlcv(cached)

    # Extra 2-year buffer so 200-day SMA is warm well before the 10-year window
    start_date = (datetime.now() - timedelta(days=(cfg.data.history_years + 2) * 365)).strftime(
        "%Y-%m-%d"
    )
    raw = yf.Ticker(symbol).history(start=start_date, auto_adjust=True, actions=False)
    if raw is None or raw.empty:
        raise RuntimeError(f"No historical data returned from yfinance for {symbol}")

    cleaned = normalize_ohlcv(raw)
    cleaned.to_parquet(path)
    return cleaned

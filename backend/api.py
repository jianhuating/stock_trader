from __future__ import annotations

from typing import Any

import pandas as pd
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.backtest import StrategyName, run_backtest
from backend.config import ROOT_DIR, ExecutionConfig, RankingConfig, ValidationConfig, load_config
from backend.data import delete_cached_ticker, fetch_stock_data, list_cached_tickers
from backend.indicators import compute_indicators
from backend.portfolio import run_portfolio_rotation
from backend.sweep import run_sweep

app = FastAPI(title="Stock Strategy Explorer API", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class RunRequest(BaseModel):
    ticker: str = "NVDA"
    strategy: StrategyName = "breakout"
    params: dict[str, Any] = Field(default_factory=dict)
    start_date: str | None = None
    end_date: str | None = None
    execution: ExecutionConfig | None = None
    ranking: RankingConfig | None = None


class SweepRequest(BaseModel):
    ticker: str = "NVDA"
    strategy: StrategyName = "breakout"
    validation: ValidationConfig | None = None
    execution: ExecutionConfig | None = None
    ranking: RankingConfig | None = None
    extra_params: dict[str, Any] = Field(default_factory=dict)


class PortfolioRequest(BaseModel):
    tickers: list[str] = Field(default_factory=lambda: ["NVDA", "AAPL"])
    strategy: StrategyName = "breakout"
    params: dict[str, Any] = Field(default_factory=dict)
    start_date: str | None = None
    end_date: str | None = None
    execution: ExecutionConfig | None = None
    ranking: RankingConfig | None = None
    max_positions: int = Field(2, ge=1, le=10)
    enable_idle_cash_parking: bool = False
    idle_cash_ticker: str = "VOO"


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/config")
def get_config() -> dict[str, Any]:
    data = load_config().model_dump()
    data["cached_tickers"] = list_cached_tickers()
    return data


@app.delete("/api/tickers/{ticker}")
def delete_ticker(ticker: str) -> dict[str, Any]:
    try:
        removed = delete_cached_ticker(ticker)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ticker": ticker.upper(), "cache_deleted": removed}


@app.get("/api/prices")
def get_prices(
    ticker: str = Query("NVDA"),
    start_date: str | None = Query(None),
    end_date: str | None = Query(None),
    lookback_days: int = Query(20, ge=2, le=250),
    refresh: bool = Query(False),
) -> dict[str, Any]:
    try:
        df_full = fetch_stock_data(ticker, refresh=refresh)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    df_ind = compute_indicators(df_full, lookback_days=lookback_days)
    window = df_ind
    if start_date:
        window = window.loc[window.index >= pd.Timestamp(start_date)]
    if end_date:
        window = window.loc[window.index <= pd.Timestamp(end_date)]

    candles = []
    volumes = []
    sma20 = []
    sma200 = []

    for dt, row in window.iterrows():
        t = dt.strftime("%Y-%m-%d")
        candles.append(
            {
                "time": t,
                "open": round(float(row["open"]), 4),
                "high": round(float(row["high"]), 4),
                "low": round(float(row["low"]), 4),
                "close": round(float(row["close"]), 4),
            }
        )
        volumes.append(
            {
                "time": t,
                "value": float(row["volume"]),
                "color": "rgba(34, 197, 94, 0.35)"
                if row["close"] >= row["open"]
                else "rgba(239, 68, 68, 0.35)",
            }
        )
        if pd.notna(row["sma_20"]):
            sma20.append({"time": t, "value": round(float(row["sma_20"]), 4)})
        if pd.notna(row["sma_200"]):
            sma200.append({"time": t, "value": round(float(row["sma_200"]), 4)})

    return {
        "ticker": ticker.upper(),
        "data_min_date": df_full.index.min().strftime("%Y-%m-%d"),
        "data_max_date": df_full.index.max().strftime("%Y-%m-%d"),
        "candles": candles,
        "volumes": volumes,
        "sma_20": sma20,
        "sma_200": sma200,
    }


@app.post("/api/run")
def api_run(req: RunRequest) -> dict[str, Any]:
    cfg = load_config()
    try:
        df_full = fetch_stock_data(req.ticker)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    exec_cfg = req.execution or cfg.execution
    rank_cfg = req.ranking or cfg.ranking
    result = run_backtest(
        df_full=df_full,
        strategy=req.strategy,
        params=req.params,
        start_date=req.start_date,
        end_date=req.end_date,
        execution=exec_cfg,
        ranking=rank_cfg,
        include_equity_curve=True,
    )
    return {
        "ticker": req.ticker.upper(),
        "strategy": req.strategy,
        "params": req.params,
        "start_date": req.start_date,
        "end_date": req.end_date,
        **result,
    }


@app.post("/api/sweep")
def api_sweep(req: SweepRequest) -> dict[str, Any]:
    cfg = load_config()
    try:
        df_full = fetch_stock_data(req.ticker)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    val_cfg = req.validation or cfg.validation
    exec_cfg = req.execution or cfg.execution
    rank_cfg = req.ranking or cfg.ranking

    try:
        result = run_sweep(
            df_full=df_full,
            strategy=req.strategy,
            validation=val_cfg,
            execution=exec_cfg,
            ranking=rank_cfg,
            extra_params=req.extra_params,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {"ticker": req.ticker.upper(), **result}


@app.post("/api/portfolio")
def api_portfolio(req: PortfolioRequest) -> dict[str, Any]:
    cfg = load_config()
    if not req.tickers:
        raise HTTPException(status_code=400, detail="Provide at least one ticker for portfolio rotation.")

    dfs: dict[str, pd.DataFrame] = {}
    for raw_sym in req.tickers:
        sym = raw_sym.upper().strip()
        if not sym or sym in dfs:
            continue
        try:
            dfs[sym] = fetch_stock_data(sym)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"{sym}: {exc}") from exc

    idle_df: pd.DataFrame | None = None
    idle_sym = req.idle_cash_ticker.upper().strip() or "VOO"
    if idle_sym in dfs:
        idle_df = dfs[idle_sym]
    elif req.enable_idle_cash_parking:
        try:
            idle_df = fetch_stock_data(idle_sym)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Idle-cash ticker {idle_sym}: {exc}") from exc

    exec_cfg = req.execution or cfg.execution
    rank_cfg = req.ranking or cfg.ranking
    result = run_portfolio_rotation(
        dfs_by_ticker=dfs,
        strategy=req.strategy,
        params=req.params,
        start_date=req.start_date,
        end_date=req.end_date,
        execution=exec_cfg,
        ranking=rank_cfg,
        max_positions=req.max_positions,
        enable_idle_cash_parking=req.enable_idle_cash_parking,
        idle_cash_df=idle_df,
        idle_cash_ticker=idle_sym,
    )
    return {
        "tickers": list(dfs.keys()),
        "strategy": req.strategy,
        "params": req.params,
        "start_date": req.start_date,
        "end_date": req.end_date,
        **result,
    }


_FRONTEND_DIST = ROOT_DIR / "frontend" / "dist"
if _FRONTEND_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(_FRONTEND_DIST), html=True), name="frontend")

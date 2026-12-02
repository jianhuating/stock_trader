from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, Field

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / "config.yaml"


class ExecutionConfig(BaseModel):
    take_profit_pct: float = Field(15.0, gt=0)
    stop_loss_pct: float = Field(10.0, gt=0)
    max_hold_days: int = Field(30, ge=1)
    cost_per_side_pct: float = Field(0.1, ge=0)
    fill_mode: Literal["intraday_hl", "close_only"] = "intraday_hl"
    max_open_positions_per_stock: int = Field(1, ge=1)

    # Toggleable strategy enhancements
    enable_trailing_stop: bool = False
    trail_activation_pct: float = Field(10.0, ge=0)
    trail_distance_pct: float = Field(6.0, gt=0)

    enable_atr_exits: bool = False
    atr_tp_mult: float = Field(2.5, gt=0)
    atr_sl_mult: float = Field(1.5, gt=0)

    enable_stagnation_exit: bool = False
    stagnation_min_return_pct: float = 3.0

    enable_bounce_confirm: bool = False


class RankingConfig(BaseModel):
    metric: Literal["return_per_day_held", "avg_return_pct", "tp_hit_rate_pct", "total_return_pct"] = (
        "return_per_day_held"
    )
    min_trades: int = Field(2, ge=0)
    low_confidence_threshold: int = Field(5, ge=1)


class FixedSplitConfig(BaseModel):
    tune_start: str = "2026-01-01"
    tune_end: str = "2026-08-31"
    test_start: str = "2026-09-01"
    test_end: str = "2026-11-15"


class TrainValTestSplitConfig(BaseModel):
    tune_start: str = "2016-01-01"
    tune_end: str = "2025-12-31"
    val_start: str = "2026-01-01"
    val_end: str = "2026-08-31"
    test_start: str = "2026-09-01"
    test_end: str = "2026-11-15"


class WalkForwardSplitConfig(BaseModel):
    start: str = "2020-01-01"
    end: str = "2026-11-15"
    tune_months: int = Field(12, ge=1)
    test_months: int = Field(3, ge=1)
    step_months: int = Field(3, ge=1)


class ValidationConfig(BaseModel):
    mode: Literal["fixed", "train_val_test", "walk_forward"] = "fixed"
    fixed: FixedSplitConfig = Field(default_factory=FixedSplitConfig)
    train_val_test: TrainValTestSplitConfig = Field(default_factory=TrainValTestSplitConfig)
    walk_forward: WalkForwardSplitConfig = Field(default_factory=WalkForwardSplitConfig)


class DataConfig(BaseModel):
    history_years: int = Field(10, ge=1)
    cache_dir: str = "data_cache"


class AppConfig(BaseModel):
    tickers: list[str] = Field(default_factory=lambda: ["NVDA", "AAPL"])
    data: DataConfig = Field(default_factory=DataConfig)
    execution: ExecutionConfig = Field(default_factory=ExecutionConfig)
    ranking: RankingConfig = Field(default_factory=RankingConfig)
    validation: ValidationConfig = Field(default_factory=ValidationConfig)
    strategies: dict[str, dict[str, Any]] = Field(default_factory=dict)


def load_config(path: Path = CONFIG_PATH) -> AppConfig:
    if not path.exists():
        return AppConfig()
    with path.open("r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    return AppConfig.model_validate(raw)

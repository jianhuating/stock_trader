from __future__ import annotations

from backend.config import (
    FixedSplitConfig,
    TrainValTestSplitConfig,
    ValidationConfig,
    WalkForwardSplitConfig,
)
from backend.splitters import build_splitter


def test_fixed_splitter():
    cfg = ValidationConfig(
        mode="fixed",
        fixed=FixedSplitConfig(
            tune_start="2026-01-01",
            tune_end="2026-08-31",
            test_start="2026-09-01",
            test_end="2026-11-15",
        ),
    )
    folds = build_splitter(cfg).split()
    assert len(folds) == 1
    assert folds[0].tune.start == "2026-01-01"
    assert folds[0].tune.end == "2026-08-31"
    assert folds[0].val is None
    assert folds[0].test.start == "2026-09-01"
    assert folds[0].test.end == "2026-11-15"


def test_train_val_test_splitter():
    cfg = ValidationConfig(
        mode="train_val_test",
        train_val_test=TrainValTestSplitConfig(
            tune_start="2016-01-01",
            tune_end="2025-12-31",
            val_start="2026-01-01",
            val_end="2026-08-31",
            test_start="2026-09-01",
            test_end="2026-11-15",
        ),
    )
    folds = build_splitter(cfg).split()
    assert len(folds) == 1
    assert folds[0].val is not None
    assert folds[0].val.start == "2026-01-01"
    assert folds[0].test.end == "2026-11-15"


def test_walk_forward_splitter():
    cfg = ValidationConfig(
        mode="walk_forward",
        walk_forward=WalkForwardSplitConfig(
            start="2024-01-01",
            end="2025-12-31",
            tune_months=12,
            test_months=3,
            step_months=3,
        ),
    )
    folds = build_splitter(cfg).split()
    assert len(folds) == 4
    assert folds[0].tune.start == "2024-01-01"
    assert folds[0].tune.end == "2024-12-31"
    assert folds[0].test.start == "2025-01-01"
    assert folds[0].test.end == "2025-03-31"
    assert folds[-1].test.end == "2025-12-31"

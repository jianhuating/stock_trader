from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass

import pandas as pd

from backend.config import ValidationConfig


@dataclass(frozen=True)
class DateRange:
    label: str
    start: str
    end: str

    def to_dict(self) -> dict[str, str]:
        return {"label": self.label, "start": self.start, "end": self.end}


@dataclass(frozen=True)
class SplitFold:
    fold_id: int
    tune: DateRange
    test: DateRange
    val: DateRange | None = None

    def to_dict(self) -> dict:
        return {
            "fold_id": self.fold_id,
            "tune": self.tune.to_dict(),
            "val": self.val.to_dict() if self.val else None,
            "test": self.test.to_dict(),
        }


class Splitter(ABC):
    @abstractmethod
    def split(self) -> list[SplitFold]:
        """Return one or more (tune, optional val, test) date-range folds."""


class FixedSplitter(Splitter):
    def __init__(self, tune_start: str, tune_end: str, test_start: str, test_end: str):
        self.tune_start = tune_start
        self.tune_end = tune_end
        self.test_start = test_start
        self.test_end = test_end

    def split(self) -> list[SplitFold]:
        return [
            SplitFold(
                fold_id=1,
                tune=DateRange("tune", self.tune_start, self.tune_end),
                test=DateRange("test", self.test_start, self.test_end),
            )
        ]


class TrainValTestSplitter(Splitter):
    def __init__(
        self,
        tune_start: str,
        tune_end: str,
        val_start: str,
        val_end: str,
        test_start: str,
        test_end: str,
    ):
        self.tune_start = tune_start
        self.tune_end = tune_end
        self.val_start = val_start
        self.val_end = val_end
        self.test_start = test_start
        self.test_end = test_end

    def split(self) -> list[SplitFold]:
        return [
            SplitFold(
                fold_id=1,
                tune=DateRange("tune", self.tune_start, self.tune_end),
                val=DateRange("val", self.val_start, self.val_end),
                test=DateRange("test", self.test_start, self.test_end),
            )
        ]


class WalkForwardSplitter(Splitter):
    def __init__(
        self,
        start: str,
        end: str,
        tune_months: int = 12,
        test_months: int = 3,
        step_months: int = 3,
    ):
        self.start = pd.Timestamp(start)
        self.end = pd.Timestamp(end)
        self.tune_months = tune_months
        self.test_months = test_months
        self.step_months = step_months

    def split(self) -> list[SplitFold]:
        folds: list[SplitFold] = []
        cursor = self.start
        fold_id = 1
        while True:
            tune_start = cursor
            tune_end = tune_start + pd.DateOffset(months=self.tune_months) - pd.Timedelta(days=1)
            test_start = tune_end + pd.Timedelta(days=1)
            test_end = test_start + pd.DateOffset(months=self.test_months) - pd.Timedelta(days=1)

            if test_start > self.end:
                break
            if test_end > self.end:
                test_end = self.end

            folds.append(
                SplitFold(
                    fold_id=fold_id,
                    tune=DateRange(
                        f"fold_{fold_id}_tune",
                        tune_start.strftime("%Y-%m-%d"),
                        tune_end.strftime("%Y-%m-%d"),
                    ),
                    test=DateRange(
                        f"fold_{fold_id}_test",
                        test_start.strftime("%Y-%m-%d"),
                        test_end.strftime("%Y-%m-%d"),
                    ),
                )
            )
            fold_id += 1
            cursor = cursor + pd.DateOffset(months=self.step_months)
            if test_end >= self.end:
                break

        return folds


def build_splitter(cfg: ValidationConfig) -> Splitter:
    if cfg.mode == "fixed":
        f = cfg.fixed
        return FixedSplitter(f.tune_start, f.tune_end, f.test_start, f.test_end)
    if cfg.mode == "train_val_test":
        t = cfg.train_val_test
        return TrainValTestSplitter(
            t.tune_start, t.tune_end, t.val_start, t.val_end, t.test_start, t.test_end
        )
    if cfg.mode == "walk_forward":
        w = cfg.walk_forward
        return WalkForwardSplitter(w.start, w.end, w.tune_months, w.test_months, w.step_months)
    raise ValueError(f"Unsupported validation mode: {cfg.mode}")

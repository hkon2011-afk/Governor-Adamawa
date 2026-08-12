"""Walk-forward validation.

Optimising on the whole dataset and reporting the result is not a backtest, it
is curve fitting with extra steps. This module splits history into consecutive
folds:

    | train | validate | test |  ->  | train | validate | test |  -> ...

* **train**    - the parameter search runs here
* **validate** - candidates are re-scored here; selection uses a *plateau*
  score (the mean objective of a parameter's neighbourhood) rather than the
  single best point, because an isolated peak is noise
* **test**     - strictly out-of-sample, touched exactly once per fold, and the
  only numbers that may be quoted as expected performance

Anchored mode grows the training window; rolling mode slides a fixed window.
The efficiency ratio (OOS expectancy / IS expectancy) is the headline
overfitting diagnostic.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Iterable, Mapping, Sequence

import numpy as np
import pandas as pd

from meanrev.backtest.engine import BacktestEngine, BacktestResult
from meanrev.backtest.metrics import PerformanceMetrics, compute_metrics
from meanrev.config.schema import Config
from meanrev.data.timeframes import bars_per_year


@dataclass(frozen=True)
class Fold:
    """One walk-forward window, in positional bar indices."""

    index: int
    train: tuple[int, int]
    validate: tuple[int, int]
    test: tuple[int, int]

    def describe(self, index: pd.DatetimeIndex) -> str:
        def span(bounds: tuple[int, int]) -> str:
            lo, hi = bounds
            return f"{index[lo]:%Y-%m-%d}..{index[min(hi, len(index)) - 1]:%Y-%m-%d}"

        return (
            f"fold {self.index}: train {span(self.train)} | "
            f"validate {span(self.validate)} | test {span(self.test)}"
        )


@dataclass
class FoldResult:
    """Outcome of one fold."""

    fold: Fold
    parameters: dict[str, float]
    train_metrics: PerformanceMetrics
    validate_metrics: PerformanceMetrics
    test_metrics: PerformanceMetrics
    test_result: BacktestResult | None = None
    candidates_evaluated: int = 0


@dataclass
class WalkForwardReport:
    """Aggregate walk-forward outcome."""

    folds: list[FoldResult] = field(default_factory=list)
    stitched_equity: pd.Series = field(default_factory=lambda: pd.Series(dtype="float64"))
    stitched_trades: pd.DataFrame = field(default_factory=pd.DataFrame)
    oos_metrics: PerformanceMetrics = field(default_factory=PerformanceMetrics)

    @property
    def efficiency_ratio(self) -> float:
        """Mean out-of-sample expectancy divided by mean in-sample expectancy.

        Above ~0.5 is respectable; near or below 0 means the parameters
        described the training data, not the market. A non-positive in-sample
        expectancy yields 0.0: there was no in-sample edge to carry forward, so
        the ratio has nothing to measure (reporting a large number because the
        denominator was negative would be actively misleading).
        """
        if not self.folds:
            return 0.0
        is_exp = float(np.mean([f.train_metrics.expectancy_r for f in self.folds]))
        oos_exp = float(np.mean([f.test_metrics.expectancy_r for f in self.folds]))
        if is_exp <= 0:
            return 0.0
        return float(oos_exp / is_exp)

    @property
    def consistency(self) -> float:
        """Fraction of folds with positive out-of-sample expectancy."""
        if not self.folds:
            return 0.0
        return float(np.mean([f.test_metrics.expectancy_r > 0 for f in self.folds]))

    def parameter_stability(self) -> pd.DataFrame:
        """Chosen parameters per fold - visible drift means the edge is unstable."""
        if not self.folds:
            return pd.DataFrame()
        return pd.DataFrame([f.parameters for f in self.folds], index=[f.fold.index for f in self.folds])

    def summary(self) -> str:
        return (
            f"{len(self.folds)} folds | OOS {self.oos_metrics.summary()} | "
            f"efficiency {self.efficiency_ratio:.2f} | "
            f"consistent folds {self.consistency:.0%}"
        )


def make_folds(
    n_bars: int,
    *,
    train_bars: int,
    validate_bars: int,
    test_bars: int,
    anchored: bool = True,
    max_folds: int | None = None,
) -> list[Fold]:
    """Build consecutive train/validate/test windows."""
    if min(train_bars, validate_bars, test_bars) <= 0:
        raise ValueError("all window sizes must be positive")
    folds: list[Fold] = []
    start = 0
    index = 0
    while True:
        train_end = start + train_bars
        validate_end = train_end + validate_bars
        test_end = validate_end + test_bars
        if test_end > n_bars:
            break
        train_start = 0 if anchored else start
        folds.append(
            Fold(
                index=index,
                train=(train_start, train_end),
                validate=(train_end, validate_end),
                test=(validate_end, test_end),
            )
        )
        index += 1
        start += test_bars
        if max_folds is not None and len(folds) >= max_folds:
            break
    return folds


ObjectiveFn = Callable[[PerformanceMetrics], float]


def default_objective(metrics: PerformanceMetrics) -> float:
    """Risk-adjusted objective used for parameter selection.

    Deliberately *not* total return: it rewards expectancy per unit of risk,
    penalises drawdown, and refuses to score parameter sets with too few
    trades (an in-sample fluke on nine trades is not an edge).
    """
    if metrics.trades < 20:
        return -1e9 + metrics.trades  # keep ordering stable but strongly negative
    drawdown_penalty = 1.0 + max(metrics.max_drawdown_pct, 0.0) / 10.0
    profit_factor = min(metrics.profit_factor, 5.0) if np.isfinite(metrics.profit_factor) else 0.0
    return float(
        (metrics.expectancy_r * np.sqrt(metrics.trades) * profit_factor) / drawdown_penalty
    )


class WalkForwardAnalysis:
    """Runs the full walk-forward procedure for a single symbol."""

    def __init__(
        self,
        base_config: Config,
        candles: pd.DataFrame,
        *,
        symbol: str = "SYMBOL",
        objective: ObjectiveFn = default_objective,
    ) -> None:
        self.base_config = base_config
        self.candles = candles
        self.symbol = symbol
        self.objective = objective

    def _run_slice(self, config: Config, bounds: tuple[int, int]) -> BacktestResult:
        lo, hi = bounds
        warmup = config.warmup_bars
        window = self.candles.iloc[max(0, lo - warmup): hi]
        return BacktestEngine(config).run(window, symbol=self.symbol)

    def _metrics(self, result: BacktestResult) -> PerformanceMetrics:
        return compute_metrics(
            result.equity_curve,
            result.trades,
            bars_per_year=bars_per_year(result.timeframe),
            initial_equity=result.initial_equity,
        )

    def run(
        self,
        parameter_grid: Sequence[Mapping[str, float]],
        *,
        train_bars: int,
        validate_bars: int,
        test_bars: int,
        anchored: bool = True,
        max_folds: int | None = None,
        neighbourhood: int = 1,
    ) -> WalkForwardReport:
        """Execute walk-forward over ``parameter_grid``.

        ``neighbourhood`` controls plateau selection: a candidate's score is
        averaged with its ``k`` nearest neighbours in parameter space, so a
        lone spike cannot win.
        """
        if not parameter_grid:
            raise ValueError("parameter_grid must not be empty")

        folds = make_folds(
            len(self.candles),
            train_bars=train_bars,
            validate_bars=validate_bars,
            test_bars=test_bars,
            anchored=anchored,
            max_folds=max_folds,
        )
        if not folds:
            raise ValueError(
                f"not enough data for a single fold: {len(self.candles)} bars < "
                f"{train_bars + validate_bars + test_bars} required"
            )

        report = WalkForwardReport()
        equity_pieces: list[pd.Series] = []
        trade_frames: list[pd.DataFrame] = []

        for fold in folds:
            scored: list[tuple[float, Mapping[str, float], PerformanceMetrics]] = []
            for params in parameter_grid:
                config = self.base_config.replace(**dict(params))
                train_metrics = self._metrics(self._run_slice(config, fold.train))
                scored.append((self.objective(train_metrics), params, train_metrics))

            plateau = _plateau_scores([s for s, _, _ in scored], parameter_grid, neighbourhood)
            best_i = int(np.argmax(plateau))
            best_params = dict(scored[best_i][1])
            best_config = self.base_config.replace(**best_params)

            validate_metrics = self._metrics(self._run_slice(best_config, fold.validate))
            test_result = self._run_slice(best_config, fold.test)
            test_metrics = self._metrics(test_result)

            report.folds.append(
                FoldResult(
                    fold=fold,
                    parameters=best_params,
                    train_metrics=scored[best_i][2],
                    validate_metrics=validate_metrics,
                    test_metrics=test_metrics,
                    test_result=test_result,
                    candidates_evaluated=len(parameter_grid),
                )
            )
            equity_pieces.append(test_result.equity_curve)
            if not test_result.trades.empty:
                trade_frames.append(test_result.trades)

        report.stitched_equity = _stitch_equity(
            equity_pieces, self.base_config.backtest.initial_equity
        )
        report.stitched_trades = (
            pd.concat(trade_frames, ignore_index=True) if trade_frames else pd.DataFrame()
        )
        report.oos_metrics = compute_metrics(
            report.stitched_equity,
            report.stitched_trades,
            bars_per_year=bars_per_year(self.base_config.timeframes.execution),
            initial_equity=self.base_config.backtest.initial_equity,
        )
        return report


def _plateau_scores(
    scores: Sequence[float], grid: Sequence[Mapping[str, float]], k: int
) -> np.ndarray:
    """Smooth raw scores over each candidate's nearest neighbours in parameter space."""
    raw = np.asarray(scores, dtype="float64")
    if k <= 0 or len(grid) < 3:
        return raw

    keys = sorted({key for params in grid for key in params})
    matrix = np.array(
        [[float(params.get(key, 0.0)) for key in keys] for params in grid], dtype="float64"
    )
    spread = matrix.std(axis=0)
    spread[spread == 0] = 1.0
    normalised = matrix / spread

    smoothed = np.empty_like(raw)
    for i in range(len(raw)):
        distances = np.linalg.norm(normalised - normalised[i], axis=1)
        neighbours = np.argsort(distances)[: k + 1]
        smoothed[i] = float(raw[neighbours].mean())
    return smoothed


def _stitch_equity(pieces: Iterable[pd.Series], initial_equity: float) -> pd.Series:
    """Chain out-of-sample equity curves into one continuous compounded curve."""
    equity = float(initial_equity)
    chunks: list[pd.Series] = []
    for piece in pieces:
        if piece is None or piece.empty:
            continue
        scaled = piece / piece.iloc[0] * equity
        equity = float(scaled.iloc[-1])
        chunks.append(scaled)
    if not chunks:
        return pd.Series(dtype="float64")
    return pd.concat(chunks).sort_index()

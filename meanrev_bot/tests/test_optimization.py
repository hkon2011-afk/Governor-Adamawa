"""Optimiser tests: search-space handling and anti-overfitting selection."""

from __future__ import annotations

import numpy as np
import pytest

from meanrev.backtest.metrics import PerformanceMetrics
from meanrev.backtest.walkforward import default_objective
from meanrev.config.schema import default_config
from meanrev.data.synthetic import mean_reverting_series
from meanrev.optimization.search import (
    DEFAULT_SEARCH_SPACE,
    GridOptimiser,
    OptimisationReport,
    Trial,
    expand_grid,
    overfitting_warnings,
    sample_grid,
    sensitivity_table,
)


def metrics(**kwargs) -> PerformanceMetrics:
    base = dict(trades=100, expectancy_r=0.1, profit_factor=1.4, max_drawdown_pct=5.0)
    base.update(kwargs)
    return PerformanceMetrics(**base)


# -- search space -------------------------------------------------------------


def test_expand_grid_is_the_full_product_with_mirrored_parameters():
    space = {"entry.rsi_oversold": (25.0, 30.0), "exit.stop_atr_mult": (1.0, 2.0)}
    grid = expand_grid(space)
    assert len(grid) == 4
    for params in grid:
        # Mirrored parameters are filled in so the config stays coherent.
        assert params["entry.rsi_overbought"] == pytest.approx(
            100.0 - params["entry.rsi_oversold"]
        )


def test_zscore_thresholds_are_mirrored_symmetrically():
    grid = expand_grid({"entry.zscore_long": (-2.0, -1.5)})
    for params in grid:
        assert params["entry.zscore_short"] == pytest.approx(-params["entry.zscore_long"])


def test_sample_grid_returns_unique_combinations():
    sampled = sample_grid(DEFAULT_SEARCH_SPACE, 25, seed=3)
    assert len(sampled) == 25
    signatures = {tuple(sorted(p.items())) for p in sampled}
    assert len(signatures) == 25
    # Integer-valued parameters stay integers.
    assert all(isinstance(p["indicators.bb_period"], int) for p in sampled)


def test_sampled_parameters_produce_valid_configurations():
    base = default_config()
    for params in sample_grid(DEFAULT_SEARCH_SPACE, 10, seed=9):
        base.replace(**params).validate()


# -- objective ----------------------------------------------------------------


def test_objective_refuses_to_reward_tiny_samples():
    assert default_objective(metrics(trades=5)) < -1e8
    assert default_objective(metrics(trades=100)) > 0


def test_objective_penalises_drawdown():
    shallow = default_objective(metrics(max_drawdown_pct=2.0))
    deep = default_objective(metrics(max_drawdown_pct=40.0))
    assert shallow > deep


def test_objective_rewards_expectancy_and_sample_size():
    assert default_objective(metrics(expectancy_r=0.3)) > default_objective(
        metrics(expectancy_r=0.05)
    )
    assert default_objective(metrics(trades=400)) > default_objective(metrics(trades=100))


# -- selection ------------------------------------------------------------------


def test_isolated_peak_loses_to_a_stable_plateau():
    """The core anti-overfitting behaviour, tested directly.

    A lone spike surrounded by poor neighbours must not be selected over a
    slightly lower but broadly-supported region.
    """
    trials = [
        # An isolated spike at x=10.
        Trial({"a": 10.0}, metrics(expectancy_r=0.9), score=10.0),
        Trial({"a": 11.0}, metrics(), score=-5.0),
        Trial({"a": 9.0}, metrics(), score=-5.0),
        # A plateau around x=20.
        Trial({"a": 20.0}, metrics(), score=4.0),
        Trial({"a": 21.0}, metrics(), score=4.2),
        Trial({"a": 19.0}, metrics(), score=3.8),
    ]
    optimiser = GridOptimiser(default_config(), mean_reverting_series(n=10))
    optimiser._evaluate = lambda params: next(  # type: ignore[assignment]
        t for t in trials if t.parameters == dict(params)
    )
    report = optimiser.run({"a": (10.0, 11.0, 9.0, 20.0, 21.0, 19.0)}, neighbours=2)

    assert report.peak.parameters["a"] == 10.0     # highest raw score
    assert report.best.parameters["a"] in (19.0, 20.0, 21.0)  # plateau wins
    assert "isolated peak" in report.summary()


def test_unscored_trials_never_outrank_scored_ones():
    report = OptimisationReport(trials=[
        Trial({"a": 1.0}, metrics(trades=2), score=-1e9),            # too few trades
        Trial({"a": 2.0}, metrics(), score=0.5, plateau_score=0.4, scored=True),
    ])
    frame = report.frame()
    assert frame.iloc[0]["a"] == 2.0
    assert len(report.frame(scored_only=True)) == 1


def test_optimiser_runs_end_to_end_on_synthetic_data():
    cfg = default_config().replace(**{
        "entry.rsi_oversold": 40.0, "entry.rsi_overbought": 60.0,
        "entry.zscore_long": -1.3, "entry.zscore_short": 1.3,
        "entry.min_net_edge_bps": 8.0, "regime.adx_range_max": 25.0,
    })
    optimiser = GridOptimiser(cfg, mean_reverting_series(n=18_000, seed=42),
                              symbol="X/USDT", min_trades=5)
    report = optimiser.run(
        {"exit.stop_atr_mult": (1.0, 1.5, 2.0), "exit.time_stop_bars": (24, 48)},
        neighbours=2,
    )
    assert len(report.trials) == 6
    assert all(t.ok for t in report.trials)
    assert not report.frame().empty


def test_failed_trials_do_not_abort_the_sweep():
    optimiser = GridOptimiser(default_config(), mean_reverting_series(n=10))
    report = optimiser.run({"indicators.bb_period": (2, 3)}, neighbours=1)
    assert len(report.trials) == 2
    # Nothing valid, but the sweep completed and reported why.
    assert report.best is None
    assert "no valid trials" in report.summary()


def test_sensitivity_table_groups_by_parameter():
    report = OptimisationReport(trials=[
        Trial({"exit.stop_atr_mult": 1.0}, metrics(), score=1.0, scored=True),
        Trial({"exit.stop_atr_mult": 1.0}, metrics(), score=2.0, scored=True),
        Trial({"exit.stop_atr_mult": 2.0}, metrics(), score=5.0, scored=True),
    ])
    table = sensitivity_table(report, "exit.stop_atr_mult")
    assert list(table.index) == [1.0, 2.0]
    assert table.loc[1.0, "mean_score"] == pytest.approx(1.5)
    assert table.loc[2.0, "trials"] == 1


def test_overfitting_warnings_flag_a_narrow_edge():
    trials = [Trial({"a": float(i)}, metrics(expectancy_r=-0.1), score=-1.0, scored=True)
              for i in range(12)]
    trials.append(Trial({"a": 99.0}, metrics(expectancy_r=0.5), score=50.0, scored=True))
    report = OptimisationReport(
        trials=trials, best=trials[0], peak=trials[-1]
    )
    warnings = overfitting_warnings(report)
    assert any("narrow parameter choice" in w for w in warnings)
    assert any("noise" in w for w in warnings)


def test_overfitting_warnings_handle_empty_input():
    assert overfitting_warnings(OptimisationReport()) == ["no trials to analyse"]

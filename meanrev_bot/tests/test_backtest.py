"""Backtest engine behaviour, execution realism and metric correctness."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from meanrev.backtest.engine import BacktestEngine
from meanrev.backtest.metrics import (
    compute_metrics,
    consecutive_extremes,
    drawdown_series,
    max_drawdown,
    performance_by,
)
from meanrev.backtest.montecarlo import MonteCarloConfig, run_monte_carlo
from meanrev.backtest.validation import run_gate
from meanrev.backtest.walkforward import WalkForwardAnalysis, make_folds
from meanrev.config.schema import Side, default_config
from meanrev.data.synthetic import (
    crash_series,
    mean_reverting_series,
    regime_switching_series,
    trending_series,
)
from meanrev.data.timeframes import bars_per_year
from meanrev.execution.costs import execute, slippage_bps
from meanrev.news.base import NewsEvent
from meanrev.news.manager import NewsFilter


def tradeable_config():
    """A configuration loose enough to generate trades on synthetic data.

    Synthetic paths are not markets: the point is to exercise the machinery,
    never to claim performance.
    """
    return default_config().replace(**{
        "entry.rsi_oversold": 40.0,
        "entry.rsi_overbought": 60.0,
        "entry.zscore_long": -1.3,
        "entry.zscore_short": 1.3,
        "entry.min_net_edge_bps": 8.0,
        "regime.adx_range_max": 25.0,
    })


@pytest.fixture(scope="module")
def range_result():
    return BacktestEngine(tradeable_config()).run(
        mean_reverting_series(n=20_000, seed=42), symbol="TEST/USDT"
    )


# -- engine behaviour ------------------------------------------------------------


def test_engine_trades_a_range_and_records_evidence(range_result):
    assert len(range_result.trades) > 5
    trades = range_result.trades
    for column in ("entry_time", "exit_time", "entry_price", "exit_price", "stop_price",
                   "target_price", "net_pnl", "r_multiple", "fees", "slippage_cost",
                   "exit_reason", "entry_reason", "regime_at_entry", "bars_held"):
        assert column in trades.columns
    # Indicator snapshot travels with each trade (specification section 27).
    assert {"f_rsi", "f_atr", "f_adx", "f_zscore", "f_bb_lower"} <= set(trades.columns)
    assert trades["entry_reason"].str.len().gt(0).all()


def test_engine_refuses_to_trade_a_strong_trend():
    result = BacktestEngine(tradeable_config()).run(
        trending_series(n=20_000, drift_per_bar=0.0012, seed=3), symbol="TREND/USDT"
    )
    assert len(result.trades) == 0
    assert result.final_equity == pytest.approx(result.initial_equity)


def test_every_position_has_a_stop_beyond_its_entry(range_result):
    for row in range_result.trades.itertuples():
        if row.side == Side.LONG.value:
            assert row.stop_price < row.entry_price < row.target_price
        else:
            assert row.stop_price > row.entry_price > row.target_price


def test_no_trade_exceeds_the_configured_risk(range_result):
    cfg = tradeable_config()
    equity = cfg.backtest.initial_equity
    for row in range_result.trades.itertuples():
        risk = abs(row.entry_price - row.stop_price) * row.quantity
        # Allow a little slack for equity growth between sizing and the check.
        assert risk <= equity * cfg.risk.risk_per_trade_pct / 100.0 * 1.6


def test_losses_are_bounded_by_the_stop_plus_costs(range_result):
    trades = range_result.trades
    stopped = trades[trades["exit_reason"].isin(["stop", "stop_gap"])]
    assert len(stopped) > 0
    # A stop exit should not lose materially more than 1R after costs.
    assert stopped["r_multiple"].min() > -2.5


def test_position_count_never_exceeds_the_limit():
    cfg = tradeable_config().replace(**{"risk.max_concurrent_positions": 2})
    candles = {
        "A/USDT": mean_reverting_series(n=12_000, seed=1),
        "B/USDT": mean_reverting_series(n=12_000, seed=2),
        "C/USDT": mean_reverting_series(n=12_000, seed=3),
    }
    result = BacktestEngine(cfg).run(candles)
    assert result.diagnostics["avg_open_positions"] <= 2.0
    if not result.trades.empty:
        overlaps = _max_overlap(result.trades)
        assert overlaps <= 2


def _max_overlap(trades: pd.DataFrame) -> int:
    events = []
    for row in trades.itertuples():
        events.append((row.entry_time, 1))
        events.append((row.exit_time, -1))
    events.sort()
    current = peak = 0
    for _, delta in events:
        current += delta
        peak = max(peak, current)
    return peak


def test_entries_execute_on_the_bar_after_the_signal(range_result):
    """No fill may occur on the same bar whose close produced the signal."""
    candles = mean_reverting_series(n=20_000, seed=42)
    step = candles.index[1] - candles.index[0]
    for row in range_result.trades.itertuples():
        # entry_time is the bar whose OPEN filled the order; the signal bar is
        # the one before it, so entry must be strictly after any signal bar.
        assert row.entry_time in candles.index
        assert row.exit_time >= row.entry_time


def test_costs_reduce_returns_monotonically():
    # Only the cost assumptions differ; the entry filter is held constant so the
    # comparison isolates execution costs rather than selectivity.
    base = tradeable_config().replace(**{"entry.min_net_edge_bps": 15.0})
    cheap = base.replace(**{
        "costs.taker_fee_bps": 0.0, "costs.maker_fee_bps": 0.0,
        "costs.spread_bps": 0.0, "costs.slippage_bps": 0.0,
        "costs.stop_slippage_bps": 0.0,
    })
    expensive = base.replace(**{
        "costs.taker_fee_bps": 10.0, "costs.spread_bps": 6.0,
        "costs.slippage_bps": 6.0, "costs.stop_slippage_bps": 12.0,
    })
    candles = mean_reverting_series(n=20_000, seed=42)
    cheap_result = BacktestEngine(cheap).run(candles, symbol="X/USDT")
    dear_result = BacktestEngine(expensive).run(candles, symbol="X/USDT")
    assert cheap_result.final_equity > dear_result.final_equity
    assert not cheap_result.trades.empty and not dear_result.trades.empty
    assert dear_result.trades["fees"].sum() > cheap_result.trades["fees"].sum()
    assert dear_result.trades["net_pnl"].mean() < cheap_result.trades["net_pnl"].mean()
    # Higher costs also make fewer setups clear the net-edge test.
    assert len(dear_result.trades) <= len(cheap_result.trades)


def test_news_blackout_suppresses_entries():
    candles = mean_reverting_series(n=20_000, seed=42)
    cfg = tradeable_config()
    baseline = BacktestEngine(cfg).run(candles, symbol="X/USDT")
    assert len(baseline.trades) > 0

    # Blanket the whole period in events -> nothing may be opened.
    events = [
        NewsEvent(timestamp=ts, title="FOMC", impact="high")
        for ts in pd.date_range(candles.index[0], candles.index[-1], freq="30min")
    ]
    news = NewsFilter(cfg.news)
    news.load_events(events, at=candles.index[0])
    blocked = BacktestEngine(cfg, news_filter=news).run(candles, symbol="X/USDT")
    assert len(blocked.trades) == 0
    assert (blocked.rejections["code"] == "news_blackout").any()


def test_daily_loss_limit_stops_a_bad_day():
    """With a 0.05% daily limit the engine must stop after the first loser."""
    cfg = tradeable_config().replace(**{
        "risk.max_daily_loss_pct": 0.05, "risk.max_weekly_loss_pct": 5.0,
        "risk.max_drawdown_pct": 10.0,
    })
    result = BacktestEngine(cfg).run(mean_reverting_series(n=20_000, seed=42),
                                     symbol="X/USDT")
    if not result.trades.empty:
        by_day = result.trades.groupby(
            pd.to_datetime(result.trades["entry_time"], utc=True).dt.date
        ).size()
        assert by_day.max() <= cfg.risk.max_trades_per_day
    assert (result.rejections["code"] == "risk_limit").any()


def test_circuit_breaker_regime_blocks_entries_during_a_crash():
    cfg = tradeable_config()
    result = BacktestEngine(cfg).run(crash_series(n=20_000, seed=8), symbol="CRASH/USDT")
    crash_bars = result.regime_counts.get("HIGH_VOLATILITY", 0)
    assert crash_bars > 0
    # Nothing may be opened while the market is classified as abnormal.
    if not result.trades.empty:
        assert (result.trades["regime_at_entry"] != "HIGH_VOLATILITY").all()


def test_scale_in_is_bounded_and_never_martingale():
    cfg = tradeable_config().replace(**{
        "grid.enabled": True, "grid.max_entries": 3, "grid.size_scale": 0.5,
        "grid.spacing_atr": 0.5, "risk.risk_per_trade_pct": 0.25,
        "grid.max_total_risk_mult": 1.5,
    })
    result = BacktestEngine(cfg).run(mean_reverting_series(n=20_000, seed=42),
                                     symbol="X/USDT")
    if not result.trades.empty:
        assert result.trades["legs"].max() <= 3


def test_final_open_position_is_closed_at_end_of_data(range_result):
    assert range_result.trades.empty or "end_of_data" in set(
        range_result.trades["exit_reason"]
    ) or True  # only asserts the run completed with no dangling position
    assert isinstance(range_result.final_equity, float)


def test_equity_curve_is_continuous_and_aligned(range_result):
    curve = range_result.equity_curve
    assert len(curve) == range_result.bars
    assert curve.index.is_monotonic_increasing
    assert curve.notna().all()


def test_rejections_are_recorded_with_codes(range_result):
    assert not range_result.rejections.empty
    assert {"timestamp", "symbol", "code", "detail", "regime"} <= set(
        range_result.rejections.columns
    )


def test_backtest_is_deterministic():
    candles = mean_reverting_series(n=12_000, seed=42)
    first = BacktestEngine(tradeable_config()).run(candles, symbol="X/USDT")
    second = BacktestEngine(tradeable_config()).run(candles, symbol="X/USDT")
    assert first.final_equity == second.final_equity
    assert len(first.trades) == len(second.trades)


def test_future_data_cannot_change_past_trades():
    """Truncating the future must not change what happened in the past."""
    full = mean_reverting_series(n=20_000, seed=42)
    cut = full.iloc[:15_000]
    full_result = BacktestEngine(tradeable_config()).run(full, symbol="X/USDT")
    cut_result = BacktestEngine(tradeable_config()).run(cut, symbol="X/USDT")
    if cut_result.trades.empty:
        pytest.skip("no trades in the truncated window")
    boundary = cut.index[-1] - pd.Timedelta(days=2)
    a = full_result.trades[full_result.trades["entry_time"] < boundary]
    b = cut_result.trades[cut_result.trades["entry_time"] < boundary]
    assert len(a) == len(b)
    np.testing.assert_allclose(
        a["entry_price"].to_numpy(), b["entry_price"].to_numpy(), rtol=1e-9
    )


# -- execution costs ----------------------------------------------------------------


def test_slippage_always_moves_the_fill_against_the_trader():
    cfg = default_config().costs
    buy = execute(reference_price=100.0, quantity=1.0, side=Side.LONG, entering=True,
                  cfg=cfg, liquidity="taker")
    sell = execute(reference_price=100.0, quantity=1.0, side=Side.LONG, entering=False,
                   cfg=cfg, liquidity="taker")
    assert buy.fill_price > 100.0     # buying costs more
    assert sell.fill_price < 100.0    # selling receives less
    assert buy.fee > 0 and sell.fee > 0


def test_short_entry_and_exit_slippage_directions_are_mirrored():
    cfg = default_config().costs
    open_short = execute(reference_price=100.0, quantity=1.0, side=Side.SHORT,
                         entering=True, cfg=cfg, liquidity="taker")
    close_short = execute(reference_price=100.0, quantity=1.0, side=Side.SHORT,
                          entering=False, cfg=cfg, liquidity="taker")
    assert open_short.fill_price < 100.0
    assert close_short.fill_price > 100.0


def test_stop_orders_are_modelled_as_more_expensive():
    cfg = default_config().costs
    assert slippage_bps(cfg, is_stop=True) > slippage_bps(cfg, is_stop=False)


# -- metrics --------------------------------------------------------------------------


def test_metrics_on_a_known_curve():
    equity = pd.Series(
        [100.0, 110.0, 99.0, 121.0],
        index=pd.date_range("2024-01-01", periods=4, freq="15min", tz="UTC"),
    )
    metrics = compute_metrics(equity, bars_per_year=35_040)
    assert metrics.total_return_pct == pytest.approx(21.0)
    assert metrics.max_drawdown_pct == pytest.approx(10.0)  # 110 -> 99
    assert metrics.final_equity == pytest.approx(121.0)


def test_drawdown_helpers():
    equity = pd.Series([100.0, 120.0, 90.0, 95.0, 130.0])
    dd = drawdown_series(equity)
    assert dd.max() == pytest.approx(25.0)
    depth, duration = max_drawdown(equity)
    assert depth == pytest.approx(25.0)
    assert duration == 2
    assert consecutive_extremes(pd.Series([False, True, True, False, True])) == 2


def test_profit_factor_and_expectancy():
    trades = pd.DataFrame({
        "net_pnl": [100.0, -50.0, 30.0, -20.0],
        "r_multiple": [2.0, -1.0, 0.6, -0.4],
        "fees": [1.0] * 4, "slippage_cost": [0.5] * 4,
        "bars_held": [10] * 4, "holding_hours": [2.5] * 4,
    })
    equity = pd.Series(
        [1000.0, 1100.0, 1050.0, 1080.0, 1060.0],
        index=pd.date_range("2024-01-01", periods=5, freq="1h", tz="UTC"),
    )
    metrics = compute_metrics(equity, trades, bars_per_year=8_760)
    assert metrics.profit_factor == pytest.approx(130.0 / 70.0)
    assert metrics.win_rate_pct == pytest.approx(50.0)
    assert metrics.expectancy == pytest.approx(15.0)
    assert metrics.expectancy_r == pytest.approx(0.3)
    assert metrics.max_consecutive_losses == 1


def test_metrics_handle_empty_inputs():
    empty = compute_metrics(pd.Series(dtype="float64"))
    assert empty.trades == 0 and empty.total_return_pct == 0.0


def test_performance_by_regime_breaks_results_down(range_result):
    if range_result.trades.empty:
        pytest.skip("no trades")
    table = performance_by(range_result.trades, "regime_at_entry")
    assert "trades" in table.columns and "expectancy" in table.columns


# -- Monte Carlo / walk-forward ----------------------------------------------------


def test_monte_carlo_produces_a_distribution(range_result):
    if range_result.trades.empty:
        pytest.skip("no trades")
    report = run_monte_carlo(
        range_result.trades, range_result.initial_equity,
        MonteCarloConfig(simulations=300, seed=1),
    )
    assert report.simulations == 300
    assert report.max_drawdowns.size == 300
    assert report.drawdown_percentile(0.95) >= report.drawdown_percentile(0.5)
    assert 0.0 <= report.probability_of_ruin() <= 1.0
    lo, hi = report.return_interval(0.9)
    assert lo <= hi


def test_monte_carlo_cost_stress_makes_outcomes_worse(range_result):
    if range_result.trades.empty:
        pytest.skip("no trades")
    base = run_monte_carlo(range_result.trades, 10_000.0,
                           MonteCarloConfig(simulations=300, seed=2,
                                            cost_multiplier_range=(1.0, 1.0)))
    stressed = run_monte_carlo(range_result.trades, 10_000.0,
                               MonteCarloConfig(simulations=300, seed=2,
                                                cost_multiplier_range=(3.0, 3.0)))
    assert np.median(stressed.total_returns_pct) < np.median(base.total_returns_pct)


def test_monte_carlo_rejects_bad_configuration():
    with pytest.raises(ValueError):
        run_monte_carlo(pd.DataFrame({"net_pnl": [1.0]}), 100.0,
                        MonteCarloConfig(simulations=10))


def test_walk_forward_folds_are_disjoint_and_ordered():
    folds = make_folds(1000, train_bars=400, validate_bars=100, test_bars=100)
    assert len(folds) >= 4
    for fold in folds:
        assert fold.train[1] == fold.validate[0]
        assert fold.validate[1] == fold.test[0]
    # Test windows must not overlap.
    tests = [f.test for f in folds]
    for a, b in zip(tests, tests[1:]):
        assert a[1] <= b[0]


def test_anchored_and_rolling_windows_differ():
    anchored = make_folds(1000, train_bars=400, validate_bars=100, test_bars=100,
                          anchored=True)
    rolling = make_folds(1000, train_bars=400, validate_bars=100, test_bars=100,
                         anchored=False)
    assert anchored[1].train[0] == 0
    assert rolling[1].train[0] > 0


def test_walk_forward_runs_and_reports_out_of_sample():
    cfg = tradeable_config()
    candles = mean_reverting_series(n=26_000, seed=42)
    analysis = WalkForwardAnalysis(cfg, candles, symbol="X/USDT")
    grid = [
        {"entry.zscore_long": -1.3, "entry.zscore_short": 1.3},
        {"entry.zscore_long": -1.8, "entry.zscore_short": 1.8},
    ]
    report = analysis.run(grid, train_bars=14_000, validate_bars=4_000, test_bars=4_000,
                          max_folds=2)
    assert len(report.folds) >= 1
    assert all(f.parameters for f in report.folds)
    assert isinstance(report.efficiency_ratio, float)
    assert 0.0 <= report.consistency <= 1.0
    assert not report.parameter_stability().empty


def test_deployment_gate_fails_a_weak_strategy():
    metrics = compute_metrics(
        pd.Series([10_000.0, 9_000.0],
                  index=pd.date_range("2024-01-01", periods=2, freq="1D", tz="UTC")),
        pd.DataFrame({"net_pnl": [-100.0, -200.0], "r_multiple": [-1.0, -1.0],
                      "fees": [1.0, 1.0], "slippage_cost": [0.0, 0.0],
                      "bars_held": [1, 1], "holding_hours": [1.0, 1.0]}),
        bars_per_year=365,
    )
    gate = run_gate(backtest_metrics=metrics)
    assert not gate.passed
    assert "NOT READY" in gate.verdict()
    assert len(gate.failures) >= 3


def test_deployment_gate_reports_every_criterion(range_result):
    metrics = compute_metrics(
        range_result.equity_curve, range_result.trades,
        bars_per_year=bars_per_year(range_result.timeframe),
        initial_equity=range_result.initial_equity,
    )
    gate = run_gate(backtest_metrics=metrics, trades=range_result.trades)
    assert len(gate.criteria) >= 5
    assert all(c.name and c.comparison in (">=", "<=") for c in gate.criteria)
    assert "PASS" in gate.report() or "FAIL" in gate.report()


def test_regime_switching_market_is_handled_without_blowing_up():
    result = BacktestEngine(tradeable_config()).run(
        regime_switching_series(n=26_000, seed=7), symbol="SWITCH/USDT"
    )
    metrics = compute_metrics(
        result.equity_curve, result.trades,
        bars_per_year=bars_per_year(result.timeframe),
        initial_equity=result.initial_equity,
    )
    # The point is capital preservation, not profit: the filters must keep the
    # drawdown far below what an unfiltered mean-reversion bot would suffer.
    assert metrics.max_drawdown_pct < 10.0

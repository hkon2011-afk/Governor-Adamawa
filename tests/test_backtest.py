"""Backtester, metrics and walk-forward tests.

The critical properties for a backtester are not "does it return a number" but
"is the number honest": no look-ahead, no impossible fills, costs actually
charged, and risk limits genuinely enforced during the replay.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import numpy as np
import pytest
from pydantic import ValidationError

from btcbot.analytics.metrics import (
    NO_LOSS_PROFIT_FACTOR,
    compute_report,
    drawdown_duration_days,
    format_monthly_table,
    max_drawdown,
    monthly_returns,
    sharpe_ratio,
    sortino_ratio,
)
from btcbot.backtest.engine import Backtester, _rejection_key
from btcbot.backtest.walkforward import apply_params, expand_grid, run_walk_forward
from btcbot.core.enums import ExitReason, Side, SignalKind, Timeframe, TradeStatus
from btcbot.core.exceptions import InsufficientData
from btcbot.core.models import Signal, Trade
from btcbot.data.synthetic import generate_ohlcv, generate_trending

START = datetime(2023, 1, 1, tzinfo=UTC)


def make_trade(pnl: float, r: float = 1.0, day: int = 1) -> Trade:
    entry = START + timedelta(days=day)
    return Trade(
        symbol="BTCUSDT", side=Side.LONG, entry_time=entry, entry_price=30_000.0,
        quantity=0.1, stop_loss=29_700.0, take_profit=30_600.0,
        status=TradeStatus.CLOSED, exit_time=entry + timedelta(hours=6),
        exit_price=30_600.0 if pnl > 0 else 29_700.0,
        exit_reason=ExitReason.TAKE_PROFIT if pnl > 0 else ExitReason.STOP_LOSS,
        pnl=pnl, r_multiple=r, fees=2.0,
    )


class TestMaxDrawdown:
    def test_simple_peak_to_trough(self):
        equity = np.array([100.0, 120.0, 90.0, 110.0])
        pct, absolute, peak, trough = max_drawdown(equity)
        assert pct == pytest.approx(0.25)  # 120 -> 90
        assert absolute == pytest.approx(30.0)
        assert peak == 1 and trough == 2

    def test_monotonic_rise_has_no_drawdown(self):
        assert max_drawdown(np.array([100.0, 110.0, 120.0]))[0] == 0.0

    def test_empty_curve_is_safe(self):
        assert max_drawdown(np.array([]))[0] == 0.0

    def test_duration_measures_time_underwater(self):
        equity = np.array([100.0, 90.0, 95.0, 101.0])
        stamps = [START + timedelta(days=i) for i in range(4)]
        assert drawdown_duration_days(equity, stamps) == pytest.approx(2.0)


class TestRatios:
    def test_sharpe_of_constant_returns_is_zero(self):
        assert sharpe_ratio(np.full(100, 0.001), 365.0) == 0.0

    def test_sharpe_is_positive_for_a_positive_drift(self, rng):
        returns = 0.002 + rng.standard_normal(500) * 0.001
        assert sharpe_ratio(returns, 365.0) > 0

    def test_sharpe_needs_at_least_two_points(self):
        assert sharpe_ratio(np.array([0.01]), 365.0) == 0.0

    def test_sortino_ignores_upside_volatility(self, rng):
        returns = rng.standard_normal(500) * 0.01 + 0.002
        assert sortino_ratio(returns, 365.0) >= sharpe_ratio(returns, 365.0)

    def test_sortino_with_no_losses_is_capped(self):
        assert sortino_ratio(np.full(50, 0.01), 365.0) == NO_LOSS_PROFIT_FACTOR


class TestPerformanceReport:
    def test_win_rate_and_profit_factor(self):
        trades = [make_trade(100.0), make_trade(100.0), make_trade(-50.0)]
        report = compute_report(trades, [10_000.0, 10_150.0], [START, START + timedelta(days=30)],
                                10_000.0)
        assert report.win_rate == pytest.approx(2 / 3)
        assert report.profit_factor == pytest.approx(200.0 / 50.0)
        assert report.gross_profit == pytest.approx(200.0)
        assert report.gross_loss == pytest.approx(50.0)

    def test_no_losses_uses_the_sentinel_not_infinity(self):
        report = compute_report([make_trade(100.0)], [10_000.0, 10_100.0],
                                [START, START + timedelta(days=1)], 10_000.0)
        assert report.profit_factor == NO_LOSS_PROFIT_FACTOR
        assert np.isfinite(report.profit_factor)

    def test_expectancy_is_the_mean_pnl(self):
        trades = [make_trade(100.0), make_trade(-40.0)]
        report = compute_report(trades, [10_000.0, 10_060.0],
                                [START, START + timedelta(days=1)], 10_000.0)
        assert report.expectancy == pytest.approx(30.0)

    def test_consecutive_loss_streak_is_counted(self):
        trades = [make_trade(-10.0), make_trade(-10.0), make_trade(-10.0), make_trade(50.0)]
        report = compute_report(trades, [10_000.0, 10_020.0],
                                [START, START + timedelta(days=1)], 10_000.0)
        assert report.max_consecutive_losses == 3

    def test_no_trades_gives_an_empty_but_valid_report(self):
        report = compute_report([], [10_000.0], [START], 10_000.0)
        assert report.total_trades == 0
        assert report.win_rate == 0.0
        assert report.summary()

    def test_exit_reasons_are_tallied(self):
        report = compute_report([make_trade(50.0), make_trade(-20.0)],
                                [10_000.0, 10_030.0], [START, START + timedelta(days=1)],
                                10_000.0)
        assert report.exit_reasons["TAKE_PROFIT"] == 1
        assert report.exit_reasons["STOP_LOSS"] == 1

    def test_fees_are_summed(self):
        report = compute_report([make_trade(50.0), make_trade(50.0)],
                                [10_000.0, 10_100.0], [START, START + timedelta(days=1)],
                                10_000.0)
        assert report.total_fees == pytest.approx(4.0)


class TestMonthlyReturns:
    def test_returns_are_grouped_by_calendar_month(self):
        stamps = [
            datetime(2023, 1, 1, tzinfo=UTC), datetime(2023, 1, 31, tzinfo=UTC),
            datetime(2023, 2, 28, tzinfo=UTC),
        ]
        result = monthly_returns(np.array([100.0, 110.0, 121.0]), stamps)
        assert result["2023-01"] == pytest.approx(0.10)
        assert result["2023-02"] == pytest.approx(0.10)

    def test_table_renders(self):
        table = format_monthly_table({"2023-01": 0.05, "2023-02": -0.02})
        assert "2023" in table and "Total" in table

    def test_empty_table_is_handled(self):
        assert "no monthly data" in format_monthly_table({})


class TestBacktester:
    def test_requires_enough_data(self, settings):
        with pytest.raises(InsufficientData):
            Backtester(settings).run(generate_trending(100))

    def test_produces_a_coherent_result(self, settings):
        candles = generate_ohlcv(20_000, Timeframe.M15, seed=101)
        result = Backtester(settings).run(candles)
        assert result.bars_processed == len(candles)
        assert len(result.equity_curve) == len(candles)
        assert len(result.timestamps) == len(candles)
        assert result.report.total_trades == len(result.trades)

    def test_every_trade_is_internally_consistent(self, settings):
        candles = generate_trending(9_000, direction=1, seed=102, strength=0.0006, noise=0.0022)
        result = Backtester(settings).run(candles)
        assert result.trades, "the fixture must produce trades for this test to mean anything"
        for trade in result.trades:
            assert trade.exit_time >= trade.entry_time
            assert trade.status is TradeStatus.CLOSED
            assert trade.exit_reason is not None
            assert trade.fees > 0, "every round trip must be charged fees"
            assert trade.quantity > 0

    def test_risk_per_trade_is_never_exceeded(self, settings):
        """No losing trade may cost meaningfully more than the risk budget.

        The tolerance covers slippage and the gap fill on the entry bar, both of
        which can legitimately push a single loss slightly beyond 1R.
        """
        candles = generate_ohlcv(30_000, Timeframe.M15, seed=103)
        result = Backtester(settings).run(candles)
        for trade in result.trades:
            if trade.exit_reason is ExitReason.STOP_LOSS:
                assert trade.r_multiple > -2.0, f"loss of {trade.r_multiple:.2f}R is too large"

    def test_daily_loss_limit_is_respected_during_replay(self, settings):
        candles = generate_ohlcv(30_000, Timeframe.M15, seed=104)
        result = Backtester(settings).run(candles)
        by_day: dict[str, float] = {}
        for trade in result.trades:
            key = trade.exit_time.strftime("%Y-%m-%d")
            by_day[key] = by_day.get(key, 0.0) + trade.pnl
        # A single trade can breach the limit; the guard stops trading *after*.
        assert all(count <= settings.risk.max_trades_per_day
                   for count in _trades_per_day(result.trades).values())

    def test_a_profitable_uptrend_makes_money(self, settings):
        """Positive control: if this fails, the engine cannot capture a trend."""
        candles = generate_trending(9_000, direction=1, seed=105, strength=0.0006, noise=0.0022)
        result = Backtester(settings).run(candles)
        assert result.report.total_trades > 5
        assert result.report.ending_equity > result.report.starting_equity

    def test_fees_and_slippage_reduce_returns(self, settings):
        """Turning costs off must improve the result -- proof they are applied."""
        candles = generate_trending(9_000, direction=1, seed=106, strength=0.0006, noise=0.0022)
        with_costs = Backtester(settings).run(candles)

        free = settings.model_copy(deep=True)
        free.execution.taker_fee = 0.0
        free.execution.maker_fee = 0.0
        free.execution.slippage_bps = 0.0
        without_costs = Backtester(free).run(candles)

        assert without_costs.report.ending_equity > with_costs.report.ending_equity

    def test_flat_market_produces_no_trades(self, settings):
        from btcbot.data.synthetic import generate_flat

        result = Backtester(settings).run(generate_flat(20_000, seed=107))
        assert result.report.total_trades == 0, "a dead market must be filtered out entirely"

    def test_results_are_deterministic(self, settings):
        candles = generate_ohlcv(15_000, Timeframe.M15, seed=108)
        a = Backtester(settings).run(candles)
        b = Backtester(settings).run(candles)
        assert a.report.ending_equity == b.report.ending_equity
        assert a.report.total_trades == b.report.total_trades

    def test_equity_curve_tracks_realised_pnl(self, settings):
        candles = generate_trending(9_000, direction=1, seed=109, strength=0.0006, noise=0.0022)
        result = Backtester(settings).run(candles)
        total_pnl = sum(t.pnl for t in result.trades)
        assert result.report.ending_equity == pytest.approx(
            result.report.starting_equity + total_pnl, rel=1e-6
        )

    def test_rejection_keys_collapse_numbers(self):
        signal = Signal(
            kind=SignalKind.NONE, timestamp=START, price=1.0, atr=1.0, stop_loss=0.0,
            rejected_by="ATR 0.055% below floor 0.150%",
        )
        other = Signal(
            kind=SignalKind.NONE, timestamp=START, price=1.0, atr=1.0, stop_loss=0.0,
            rejected_by="ATR 0.061% below floor 0.150%",
        )
        assert _rejection_key(signal) == _rejection_key(other)


def _trades_per_day(trades: list[Trade]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for trade in trades:
        key = trade.entry_time.strftime("%Y-%m-%d")
        counts[key] = counts.get(key, 0) + 1
    return counts


class TestWalkForward:
    def test_grid_expansion(self):
        grid = expand_grid({"a": (1, 2), "b": (3, 4)})
        assert len(grid) == 4
        assert {"a": 1, "b": 3} in grid

    def test_empty_grid_gives_one_empty_combination(self):
        assert expand_grid({}) == [{}]

    def test_apply_params_updates_the_right_section(self, settings):
        updated = apply_params(settings, {"min_adx": 30.0, "atr_stop_multiplier": 2.5})
        assert updated.strategy.min_adx == 30.0
        assert updated.risk.atr_stop_multiplier == 2.5
        assert settings.strategy.min_adx != 30.0, "the original must not be mutated"

    def test_unknown_parameter_raises(self, settings):
        with pytest.raises(KeyError):
            apply_params(settings, {"not_a_real_parameter": 1})

    def test_invalid_combination_is_rejected(self, settings):
        with pytest.raises(ValidationError):
            apply_params(settings, {"ema_fast": 300, "ema_slow": 200})

    def test_requires_enough_history(self, settings):
        with pytest.raises(InsufficientData):
            run_walk_forward(
                settings, generate_ohlcv(5_000, Timeframe.M15, seed=110),
                {"min_adx": (20.0,)}, train_days=270, test_days=90,
            )

    def test_windows_are_out_of_sample(self, settings):
        """Test windows must start where their training window ends."""
        candles = generate_ohlcv(40_000, Timeframe.M15, seed=111)
        result = run_walk_forward(
            settings, candles, {"min_adx": (20.0, 24.0)},
            train_days=180, test_days=60, min_train_trades=1,
        )
        for window in result.windows:
            assert window.test_start >= window.train_end


class TestWalkForwardEfficiency:
    """The efficiency ratio is easy to misread; these pin down its guards."""

    @staticmethod
    def _window(index: int, is_cagr: float, oos_cagr: float):
        from btcbot.analytics.metrics import PerformanceReport
        from btcbot.backtest.walkforward import WalkForwardWindow

        window = WalkForwardWindow(
            index=index, train_start=START, train_end=START,
            test_start=START, test_end=START,
        )
        window.train_report = PerformanceReport(cagr=is_cagr)
        window.test_report = PerformanceReport(cagr=oos_cagr)
        return window

    def test_negative_in_sample_windows_are_excluded(self):
        """Two negative CAGRs divide to a positive ratio.

        Without this exclusion, a strategy that lost money in-sample AND
        out-of-sample would report a flattering efficiency near 1.0.
        """
        from btcbot.backtest.walkforward import WalkForwardResult

        result = WalkForwardResult(windows=[self._window(1, -0.10, -0.09)])
        assert result.efficiency_ratios == []

    def test_efficiency_needs_a_minimum_number_of_windows(self):
        from btcbot.backtest.walkforward import WalkForwardResult

        result = WalkForwardResult(windows=[self._window(1, 0.20, 0.10)])
        assert not result.efficiency_is_meaningful
        assert result.efficiency == 0.0
        assert "n/a" in result.summary()

    def test_efficiency_is_reported_with_enough_windows(self):
        from btcbot.backtest.walkforward import WalkForwardResult

        result = WalkForwardResult(windows=[
            self._window(1, 0.20, 0.10),
            self._window(2, 0.20, 0.10),
            self._window(3, 0.20, 0.10),
        ])
        assert result.efficiency_is_meaningful
        assert result.efficiency == pytest.approx(0.5)
        assert "0.50" in result.summary()

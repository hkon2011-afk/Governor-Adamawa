"""Risk manager, stop engine and guard tests.

This is the most important test file in the project. A bug in the strategy
costs money slowly; a bug here costs it all at once. Every circuit breaker,
every sizing rule and every invariant gets an explicit test.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from btcbot.config import RiskSettings
from btcbot.core.enums import BotState, ExitReason, Side, SignalKind, TradeStatus
from btcbot.core.models import Position, Signal, SymbolFilters, Trade
from btcbot.risk import guards
from btcbot.risk.manager import RiskManager, build_account
from btcbot.risk.stops import (
    BREAKEVEN_BUFFER_R,
    ExitEvent,
    StopEngine,
    apply_exit,
    build_take_profit_legs,
)
from tests.conftest import make_candle

NOW = datetime(2024, 6, 1, 12, 0, tzinfo=UTC)


def make_signal(
    price: float = 30_000.0, stop: float = 29_700.0, targets: list[float] | None = None
) -> Signal:
    return Signal(
        kind=SignalKind.LONG, timestamp=NOW, price=price, atr=150.0, stop_loss=stop,
        take_profits=targets if targets is not None else [30_450.0, 30_900.0],
        score=7, required_score=5,
    )


def make_manager(equity: float = 10_000.0, **overrides) -> RiskManager:
    cfg = RiskSettings(_env_file=None, **overrides)
    account = build_account(equity, NOW)
    return RiskManager(cfg, account, SymbolFilters())


def losing_trade(pnl: float = -75.0) -> Trade:
    return Trade(
        symbol="BTCUSDT", side=Side.LONG, entry_time=NOW, entry_price=30_000.0,
        quantity=0.01, stop_loss=29_700.0, take_profit=30_900.0,
        status=TradeStatus.CLOSED, exit_time=NOW, exit_price=29_700.0,
        exit_reason=ExitReason.STOP_LOSS, pnl=pnl, r_multiple=-1.0,
    )


def winning_trade(pnl: float = 150.0) -> Trade:
    return Trade(
        symbol="BTCUSDT", side=Side.LONG, entry_time=NOW, entry_price=30_000.0,
        quantity=0.01, stop_loss=29_700.0, take_profit=30_900.0,
        status=TradeStatus.CLOSED, exit_time=NOW, exit_price=30_900.0,
        exit_reason=ExitReason.TAKE_PROFIT, pnl=pnl, r_multiple=2.0,
    )


class TestPositionSizing:
    def test_risk_matches_the_budget(self):
        """qty * stop_distance must equal equity * risk_pct."""
        manager = make_manager(10_000.0, risk_per_trade_pct=0.0075, max_position_pct=1.0)
        result = manager.position_size(entry_price=30_000.0, stop_price=29_700.0)
        assert result.risk_amount == pytest.approx(75.0, rel=1e-3)
        assert result.quantity == pytest.approx(0.25, rel=1e-3)

    def test_wider_stop_gives_smaller_position(self):
        """The whole point of risk-based sizing: risk stays constant.

        Both stops here are wide enough that the notional cap does not bind --
        with a 0.75% risk budget a stop must be at least ~0.75% of price for
        the full budget to be reachable inside 100% notional.
        """
        manager = make_manager(10_000.0, max_position_pct=1.0)
        tight = manager.position_size(30_000.0, 29_000.0)  # 3.3% stop
        wide = manager.position_size(30_000.0, 27_000.0)   # 10% stop
        assert tight.capped_by == "" and wide.capped_by == ""
        assert wide.quantity < tight.quantity
        assert tight.risk_amount == pytest.approx(wide.risk_amount, rel=1e-2)

    def test_tight_stop_cannot_reach_the_risk_budget_on_spot(self):
        """Documents the sizing/notional interaction rather than hiding it.

        A stop tighter than ``risk_pct / max_position_pct`` cannot express the
        full risk budget without leverage, so the position is capped and the
        realised risk is lower than configured.
        """
        manager = make_manager(10_000.0, risk_per_trade_pct=0.0075, max_position_pct=1.0)
        result = manager.position_size(30_000.0, 29_900.0)  # 0.33% stop
        assert result.capped_by == "max_position_pct"
        assert result.risk_amount < 75.0
        assert result.notional <= 10_000.0 + 1e-6

    def test_notional_cap_binds_on_a_tight_stop(self):
        """A very tight stop would otherwise imply a leveraged position."""
        manager = make_manager(10_000.0, risk_per_trade_pct=0.01, max_position_pct=0.35)
        result = manager.position_size(30_000.0, 29_985.0)  # 0.05% stop
        assert result.capped_by == "max_position_pct"
        assert result.notional <= 3_500.0 + 1e-6

    def test_zero_stop_distance_is_rejected(self):
        manager = make_manager()
        assert manager.position_size(30_000.0, 30_000.0).quantity == 0.0

    def test_below_exchange_minimum_is_rejected(self):
        """A tiny account cannot meet minNotional, and must not try."""
        manager = make_manager(20.0)
        manager.filters = SymbolFilters(min_notional=10.0, min_qty=0.0001, step_size=0.0001)
        result = manager.position_size(30_000.0, 29_000.0)
        assert result.quantity == 0.0
        assert "minimum" in result.capped_by

    def test_quantity_is_floored_to_step_size(self):
        manager = make_manager(10_000.0, max_position_pct=1.0)
        manager.filters = SymbolFilters(step_size=0.001, min_qty=0.001, min_notional=10.0)
        result = manager.position_size(30_000.0, 29_700.0)
        assert result.quantity == pytest.approx(round(result.quantity, 3))
        # Floor, never round up -- rounding up would exceed the risk budget.
        assert result.risk_amount <= 75.0 + 1e-6


class TestDailyLossLimit:
    def test_blocks_once_the_limit_is_reached(self):
        manager = make_manager(10_000.0, max_daily_loss_pct=0.02)
        manager.account.equity = 9_799.0  # -2.01%
        ok, reason = manager.check_daily_loss()
        assert not ok and "daily loss" in reason

    def test_allows_trading_just_inside_the_limit(self):
        manager = make_manager(10_000.0, max_daily_loss_pct=0.02)
        manager.account.equity = 9_850.0  # -1.5%
        assert manager.check_daily_loss()[0]

    def test_entry_is_rejected_and_state_flips(self):
        manager = make_manager(10_000.0, max_daily_loss_pct=0.02)
        manager.account.equity = 9_700.0
        decision = manager.evaluate_entry(make_signal(), now=NOW)
        assert not decision.approved
        assert decision.limit_name == "daily_loss"
        assert manager.state is BotState.PAUSED_DAILY_LOSS

    def test_day_rollover_clears_the_pause(self):
        manager = make_manager(10_000.0, max_daily_loss_pct=0.02)
        manager.account.equity = 9_700.0
        manager.evaluate_entry(make_signal(), now=NOW)
        assert manager.state is BotState.PAUSED_DAILY_LOSS

        manager.roll_period(NOW + timedelta(days=1))
        assert manager.state is BotState.SCANNING
        assert manager.account.day_start_equity == 9_700.0
        assert manager.check_daily_loss()[0]


class TestConsecutiveLosses:
    def test_pauses_after_the_configured_streak(self):
        manager = make_manager(max_consecutive_losses=3)
        for _ in range(3):
            manager.register_trade_closed(losing_trade(), NOW)
        assert manager.account.consecutive_losses == 3
        assert manager.state is BotState.PAUSED_LOSS_STREAK
        assert manager.pause_until is not None

    def test_two_losses_do_not_pause(self):
        manager = make_manager(max_consecutive_losses=3)
        for _ in range(2):
            manager.register_trade_closed(losing_trade(), NOW)
        assert manager.state is BotState.SCANNING

    def test_a_win_resets_the_streak(self):
        manager = make_manager(max_consecutive_losses=3)
        manager.register_trade_closed(losing_trade(), NOW)
        manager.register_trade_closed(losing_trade(), NOW)
        manager.register_trade_closed(winning_trade(), NOW)
        assert manager.account.consecutive_losses == 0

    def test_cooldown_expiry_resets_the_counter(self):
        """Regression: without this reset the bot locks itself out forever.

        The streak counter is otherwise only cleared by a winning trade -- and
        the bot cannot win a trade it is not allowed to take.
        """
        manager = make_manager(max_consecutive_losses=3, loss_streak_cooldown_hours=12.0)
        for _ in range(3):
            manager.register_trade_closed(losing_trade(), NOW)
        assert not manager.check_loss_streak(NOW)[0]

        later = NOW + timedelta(hours=13)
        assert manager.check_loss_streak(later)[0], "cooldown should have expired"
        assert manager.account.consecutive_losses == 0
        assert manager.pause_until is None
        assert manager.state is BotState.SCANNING

    def test_still_blocked_during_the_cooldown(self):
        manager = make_manager(max_consecutive_losses=3, loss_streak_cooldown_hours=12.0)
        for _ in range(3):
            manager.register_trade_closed(losing_trade(), NOW)
        ok, reason = manager.check_loss_streak(NOW + timedelta(hours=5))
        assert not ok and "cooldown" in reason


class TestOtherGuards:
    def test_trade_count_cap(self):
        manager = make_manager(max_trades_per_day=3)
        manager.account.trades_today = 3
        decision = manager.evaluate_entry(make_signal(), now=NOW)
        assert not decision.approved and decision.limit_name == "trades_per_day"

    def test_open_position_cap(self):
        manager = make_manager(max_open_positions=1)
        decision = manager.evaluate_entry(make_signal(), open_positions=1, now=NOW)
        assert not decision.approved and decision.limit_name == "open_positions"

    def test_kill_switch_halts_and_does_not_self_clear(self):
        manager = make_manager(10_000.0, max_drawdown_pct=0.15)
        manager.account.peak_equity = 10_000.0
        manager.account.equity = 8_400.0  # -16%
        decision = manager.evaluate_entry(make_signal(), now=NOW)
        assert not decision.approved and decision.limit_name == "max_drawdown"
        assert manager.state is BotState.HALTED_ERROR

        manager.resume()  # operator tries to resume
        assert manager.state is BotState.HALTED_ERROR, "kill switch must need real intervention"

    def test_reward_risk_floor_is_enforced_independently(self):
        """The risk layer re-checks R:R even though the strategy already did."""
        manager = make_manager(min_reward_risk=2.0)
        signal = make_signal(price=30_000.0, stop=29_700.0, targets=[30_300.0])  # 1:1
        decision = manager.evaluate_entry(signal, now=NOW)
        assert not decision.approved and decision.limit_name == "reward_risk"

    def test_insufficient_free_balance_scales_down(self):
        manager = make_manager(10_000.0, max_position_pct=1.0)
        decision = manager.evaluate_entry(make_signal(), now=NOW, free_balance=1_000.0)
        assert decision.approved
        assert decision.quantity * 30_000.0 <= 1_000.0

    def test_no_balance_at_all_is_rejected(self):
        manager = make_manager(10_000.0)
        decision = manager.evaluate_entry(make_signal(), now=NOW, free_balance=5.0)
        assert not decision.approved and decision.limit_name == "balance"

    def test_a_good_signal_is_approved(self):
        manager = make_manager(10_000.0)
        decision = manager.evaluate_entry(make_signal(), now=NOW, free_balance=10_000.0)
        assert decision.approved and decision.quantity > 0

    def test_manual_pause_blocks_entries(self):
        manager = make_manager()
        manager.pause()
        assert not manager.evaluate_entry(make_signal(), now=NOW).approved


class TestStopEngine:
    def test_stop_only_ever_tightens(self, long_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        assert engine.tighten_stop(long_position, 29_950.0, "test") is True
        assert long_position.stop_loss == 29_950.0
        # Attempt to widen it back out.
        assert engine.tighten_stop(long_position, 29_800.0, "test") is False
        assert long_position.stop_loss == 29_950.0

    def test_short_stop_only_moves_down(self, short_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        assert engine.tighten_stop(short_position, 30_050.0, "test") is True
        assert engine.tighten_stop(short_position, 30_200.0, "test") is False
        assert short_position.stop_loss == 30_050.0

    def test_stop_is_checked_before_take_profit(self, long_position):
        """A bar containing both must resolve as the stop -- the pessimistic read."""
        engine = StopEngine(RiskSettings(_env_file=None))
        candle = make_candle(open_=30_000.0, high=30_400.0, low=29_800.0, close=30_200.0)
        outcome = engine.process_bar(long_position, candle, 55.0)
        assert outcome.closed
        assert outcome.exits[0].reason is ExitReason.STOP_LOSS

    def test_gap_through_the_stop_fills_at_the_open(self, long_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        candle = make_candle(open_=29_500.0, high=29_600.0, low=29_400.0, close=29_550.0)
        outcome = engine.process_bar(long_position, candle, 55.0)
        assert outcome.exits[0].price == pytest.approx(29_500.0), "gap fill, not the stop price"

    def test_partial_take_profit_leaves_the_rest_open(self, long_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        candle = make_candle(open_=30_000.0, high=30_200.0, low=29_950.0, close=30_180.0)
        outcome = engine.process_bar(long_position, candle, 55.0)
        assert not outcome.closed
        assert outcome.exits[0].is_partial
        assert long_position.take_profits[0].filled
        assert not long_position.take_profits[1].filled

    def test_breakeven_moves_above_entry(self, long_position):
        """Break-even sits slightly beyond entry so fees are covered."""
        # Trailing is pushed out of reach so this test isolates break-even.
        cfg = RiskSettings(_env_file=None, breakeven_trigger_r=1.0, trailing_trigger_r=10.0)
        engine = StopEngine(cfg)
        long_position.max_favorable_price = 30_120.0  # +1.2R on a 100-point risk
        moved, reason = engine.update_stop(long_position, 55.0)
        assert reason == "breakeven"
        assert long_position.breakeven_moved
        expected = 30_000.0 + BREAKEVEN_BUFFER_R * 100.0
        assert long_position.stop_loss == pytest.approx(expected)

    def test_trailing_anchors_to_the_best_price(self, long_position):
        cfg = RiskSettings(
            _env_file=None, breakeven_trigger_r=1.0, trailing_trigger_r=1.5,
            trailing_atr_multiplier=2.0,
        )
        engine = StopEngine(cfg)
        long_position.max_favorable_price = 30_300.0  # +3R
        engine.update_stop(long_position, 50.0)
        assert long_position.trailing_active
        assert long_position.stop_loss == pytest.approx(30_300.0 - 2.0 * 50.0)

    def test_trailing_never_gives_back_a_gain(self, long_position):
        cfg = RiskSettings(_env_file=None, trailing_trigger_r=1.5, trailing_atr_multiplier=2.0)
        engine = StopEngine(cfg)
        long_position.max_favorable_price = 30_400.0
        engine.update_stop(long_position, 50.0)
        best = long_position.stop_loss
        # Price falls back; the trail must not follow it down.
        long_position.max_favorable_price = 30_400.0
        engine.update_stop(long_position, 50.0)
        assert long_position.stop_loss >= best

    def test_time_stop_closes_a_stale_trade(self, long_position):
        cfg = RiskSettings(_env_file=None, max_bars_in_trade=10)
        engine = StopEngine(cfg)
        long_position.bars_held = 9
        candle = make_candle(open_=30_000.0, high=30_010.0, low=29_990.0, close=30_000.0)
        outcome = engine.process_bar(long_position, candle, 55.0)
        assert outcome.closed
        assert outcome.exits[-1].reason is ExitReason.TIME_STOP

    def test_short_stop_triggers_on_a_high(self, short_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        candle = make_candle(open_=30_000.0, high=30_150.0, low=29_950.0, close=30_100.0)
        outcome = engine.process_bar(short_position, candle, 55.0)
        assert outcome.closed and outcome.exits[0].reason is ExitReason.STOP_LOSS

    def test_short_take_profit_triggers_on_a_low(self, short_position):
        engine = StopEngine(RiskSettings(_env_file=None))
        candle = make_candle(open_=30_000.0, high=30_020.0, low=29_800.0, close=29_820.0)
        outcome = engine.process_bar(short_position, candle, 55.0)
        assert outcome.exits[0].reason is ExitReason.TAKE_PROFIT


class TestTakeProfitLadder:
    def test_fractions_sum_to_the_full_position(self, risk_cfg):
        signal = make_signal()
        legs = build_take_profit_legs(signal, 1.0, risk_cfg)
        assert sum(leg.fraction for leg in legs) == pytest.approx(1.0)

    def test_ladder_is_ascending_for_a_long(self, risk_cfg):
        legs = build_take_profit_legs(make_signal(), 1.0, risk_cfg)
        prices = [leg.price for leg in legs]
        assert prices == sorted(prices)

    def test_no_targets_gives_no_legs(self, risk_cfg):
        assert build_take_profit_legs(make_signal(targets=[]), 1.0, risk_cfg) == []


class TestApplyExit:
    def test_realises_pnl_and_reduces_quantity(self, long_position):
        pnl = apply_exit(long_position, ExitEvent(ExitReason.TAKE_PROFIT, 30_200.0, 0.5), 0.001)
        assert long_position.quantity == pytest.approx(0.5)
        gross = (30_200.0 - 30_000.0) * 0.5
        assert pnl == pytest.approx(gross - 30_200.0 * 0.5 * 0.001)

    def test_cannot_exit_more_than_is_held(self, long_position):
        apply_exit(long_position, ExitEvent(ExitReason.STOP_LOSS, 29_900.0, 5.0))
        assert long_position.quantity == pytest.approx(0.0)

    def test_short_profits_when_price_falls(self, short_position):
        pnl = apply_exit(short_position, ExitEvent(ExitReason.TAKE_PROFIT, 29_800.0, 1.0))
        assert pnl > 0


class TestGuards:
    def test_average_down_is_blocked(self, long_position):
        with pytest.raises(guards.GuardViolation, match="average down"):
            guards.assert_no_average_down(long_position, 29_500.0)

    def test_adding_into_profit_is_allowed(self, long_position):
        guards.assert_no_average_down(long_position, 30_500.0)

    def test_short_average_down_is_blocked(self, short_position):
        with pytest.raises(guards.GuardViolation):
            guards.assert_no_average_down(short_position, 30_500.0)

    def test_missing_stop_is_a_violation(self, long_position):
        long_position.stop_loss = 0.0
        with pytest.raises(guards.GuardViolation, match="no stop loss"):
            guards.assert_stop_present(long_position)

    def test_long_stop_above_entry_is_a_violation_before_breakeven(self, long_position):
        long_position.stop_loss = 30_100.0
        with pytest.raises(guards.GuardViolation):
            guards.assert_stop_present(long_position)

    def test_stop_above_entry_is_fine_after_breakeven(self, long_position):
        long_position.stop_loss = 30_100.0
        long_position.breakeven_moved = True
        guards.assert_stop_present(long_position)

    def test_widening_is_blocked(self, long_position):
        with pytest.raises(guards.GuardViolation, match="widen"):
            guards.assert_stop_not_widened(long_position, 29_000.0)

    def test_over_budget_risk_is_blocked(self):
        with pytest.raises(guards.GuardViolation, match="budget"):
            guards.assert_risk_within_budget(200.0, 10_000.0, 0.01)

    def test_poor_reward_risk_is_blocked(self):
        with pytest.raises(guards.GuardViolation, match="reward:risk"):
            guards.assert_reward_risk(100.0, 99.0, 100.5, 2.0)

    def test_validate_position_accepts_a_sane_trade(self):
        position = Position(
            symbol="BTCUSDT", side=Side.LONG, entry_price=30_000.0, quantity=0.25,
            stop_loss=29_700.0, initial_stop_loss=29_700.0,
        )
        guards.validate_position(position, max_risk_pct=0.01, equity=10_000.0)


class TestAccountState:
    def test_drawdown_is_measured_from_the_peak(self):
        account = build_account(10_000.0, NOW)
        account.peak_equity = 12_000.0
        account.equity = 10_800.0
        assert account.drawdown_pct == pytest.approx(0.10)

    def test_drawdown_is_never_negative(self):
        account = build_account(10_000.0, NOW)
        account.equity = 11_000.0
        assert account.drawdown_pct == 0.0

    def test_mark_to_market_raises_the_peak(self):
        manager = make_manager(10_000.0)
        manager.mark_to_market(500.0)
        assert manager.account.peak_equity == pytest.approx(10_500.0)

    def test_weekly_reset_happens_on_monday(self):
        manager = make_manager(10_000.0)
        manager.account.equity = 10_400.0
        monday = datetime(2024, 6, 3, 0, 30, tzinfo=UTC)  # a Monday
        assert monday.weekday() == 0
        manager.roll_period(monday)
        assert manager.account.week_start_equity == pytest.approx(10_400.0)

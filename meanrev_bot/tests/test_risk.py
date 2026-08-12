"""Risk-layer tests: sizing, limits, streak/drawdown behaviour and the gate.

These are the tests that matter most. A strategy bug costs some expected
return; a risk bug costs the account.
"""

from __future__ import annotations

import pandas as pd
import pytest

from meanrev.config.schema import Regime, RiskConfig, Side, default_config
from meanrev.risk.gate import CircuitBreaker, MarketHealth, TradingGate
from meanrev.risk.manager import RiskManager, RiskState
from meanrev.risk.portfolio import ClosedTrade, Portfolio, Position
from meanrev.risk.sizing import SymbolLimits, scale_in_size, size_position


def make_position(symbol="BTC/USDT", side=Side.LONG, qty=1.0, entry=100.0,
                  stop=95.0, target=105.0) -> Position:
    return Position(
        symbol=symbol, side=side, quantity=qty, entry_price=entry, stop_price=stop,
        target_price=target, opened_at=pd.Timestamp("2024-01-01", tz="UTC"),
    )


def make_trade(net_pnl: float, *, symbol="BTC/USDT", when="2024-01-01") -> ClosedTrade:
    ts = pd.Timestamp(when, tz="UTC")
    return ClosedTrade(
        symbol=symbol, side=Side.LONG, quantity=1.0, entry_time=ts, exit_time=ts,
        entry_price=100.0, exit_price=100.0 + net_pnl, stop_price=95.0,
        target_price=105.0, gross_pnl=net_pnl, fees=0.0, slippage_cost=0.0,
        net_pnl=net_pnl, r_multiple=net_pnl / 5.0, bars_held=3, exit_reason="test",
    )


# -- sizing -------------------------------------------------------------------


def test_size_is_derived_from_risk_not_from_a_fixed_quantity():
    result = size_position(
        equity=10_000.0, entry_price=100.0, stop_price=95.0,
        risk_cfg=RiskConfig(risk_per_trade_pct=0.25, max_position_pct=100.0,
                            max_exposure_per_asset_pct=100.0,
                            max_portfolio_exposure_pct=100.0),
        limits=SymbolLimits("BTC/USDT", qty_step=1e-8),
    )
    # 0.25% of 10k = $25 risk; $5 stop distance -> 5 units.
    assert result.quantity == pytest.approx(5.0)
    assert result.risk_amount == pytest.approx(25.0)
    assert result.risk_pct == pytest.approx(0.25)


def test_wider_stop_produces_a_smaller_position_for_the_same_risk():
    kwargs = dict(
        equity=10_000.0, entry_price=100.0,
        risk_cfg=RiskConfig(max_position_pct=100.0, max_exposure_per_asset_pct=100.0,
                            max_portfolio_exposure_pct=100.0),
        limits=SymbolLimits("X", qty_step=1e-8),
    )
    tight = size_position(stop_price=99.0, **kwargs)
    wide = size_position(stop_price=90.0, **kwargs)
    assert wide.quantity < tight.quantity
    assert tight.risk_amount == pytest.approx(wide.risk_amount, rel=1e-6)


def test_position_notional_cap_binds():
    result = size_position(
        equity=10_000.0, entry_price=100.0, stop_price=99.9,
        risk_cfg=RiskConfig(risk_per_trade_pct=0.5, max_position_pct=5.0),
        limits=SymbolLimits("X", qty_step=1e-8),
    )
    assert result.constraint == "max_position"
    assert result.notional <= 10_000.0 * 0.05 + 1e-6


def test_portfolio_exposure_cap_binds():
    result = size_position(
        equity=10_000.0, entry_price=100.0, stop_price=95.0,
        risk_cfg=RiskConfig(max_portfolio_exposure_pct=10.0),
        limits=SymbolLimits("X", qty_step=1e-8),
        current_portfolio_notional=950.0,
    )
    assert result.constraint == "portfolio_exposure"
    assert result.notional <= 50.0 + 1e-6


def test_risk_multiplier_can_only_reduce_never_amplify():
    kwargs = dict(
        equity=10_000.0, entry_price=100.0, stop_price=95.0,
        risk_cfg=RiskConfig(max_position_pct=100.0, max_exposure_per_asset_pct=100.0,
                            max_portfolio_exposure_pct=100.0),
        limits=SymbolLimits("X", qty_step=1e-8),
    )
    normal = size_position(risk_multiplier=1.0, **kwargs)
    halved = size_position(risk_multiplier=0.5, **kwargs)
    amplified = size_position(risk_multiplier=4.0, **kwargs)
    assert halved.quantity == pytest.approx(normal.quantity / 2)
    assert amplified.quantity == pytest.approx(normal.quantity)  # clamped to 1.0


def test_size_rejected_below_exchange_minimums():
    result = size_position(
        equity=100.0, entry_price=50_000.0, stop_price=49_000.0,
        risk_cfg=RiskConfig(), limits=SymbolLimits("BTC/USDT", min_notional=10.0),
    )
    assert not result.ok
    assert "minimum" in result.rejected_reason


def test_quantity_rounds_down_never_up():
    limits = SymbolLimits("X", qty_step=0.1)
    assert limits.round_qty(1.99) == pytest.approx(1.9)
    assert limits.round_qty(0.05) == pytest.approx(0.0)


def test_zero_or_negative_stop_distance_is_refused():
    assert not size_position(
        equity=10_000.0, entry_price=100.0, stop_price=100.0,
        risk_cfg=RiskConfig(), limits=SymbolLimits("X"),
    ).ok


def test_scale_in_legs_shrink_and_martingale_is_impossible():
    assert scale_in_size(10.0, 0, 0.5) == pytest.approx(5.0)
    assert scale_in_size(10.0, 1, 0.5) == pytest.approx(2.5)
    with pytest.raises(ValueError):
        scale_in_size(10.0, 0, 1.5)


# -- risk manager ----------------------------------------------------------------


def test_daily_loss_limit_halts_and_resets_the_next_day():
    manager = RiskManager(RiskConfig(max_daily_loss_pct=2.0), 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01 00:00", tz="UTC"), 10_000.0)
    assert manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01 01:00", tz="UTC"),
                            portfolio=portfolio).allowed

    manager.on_bar(pd.Timestamp("2024-01-01 12:00", tz="UTC"), 9_790.0)  # -2.1%
    decision = manager.can_open(symbol="X",
                                timestamp=pd.Timestamp("2024-01-01 12:00", tz="UTC"),
                                portfolio=portfolio)
    assert not decision.allowed and "daily loss" in decision.reason
    assert manager.state == RiskState.RED

    manager.on_bar(pd.Timestamp("2024-01-02 00:00", tz="UTC"), 9_790.0)
    assert not manager.daily_halt
    assert manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-02 01:00", tz="UTC"),
                            portfolio=portfolio).allowed


def test_weekly_loss_limit_halts_until_the_week_rolls():
    manager = RiskManager(RiskConfig(max_daily_loss_pct=2.0, max_weekly_loss_pct=5.0), 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01 00:00", tz="UTC"), 10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-03 00:00", tz="UTC"), 9_400.0)  # -6% on the week
    assert manager.weekly_halt
    assert not manager.can_open(symbol="X",
                                timestamp=pd.Timestamp("2024-01-03 01:00", tz="UTC"),
                                portfolio=portfolio).allowed
    manager.on_bar(pd.Timestamp("2024-01-08 00:00", tz="UTC"), 9_400.0)  # next ISO week
    assert not manager.weekly_halt


def test_max_drawdown_latches_and_needs_a_human_to_reset():
    manager = RiskManager(RiskConfig(max_drawdown_pct=10.0), 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 12_000.0)
    manager.on_bar(pd.Timestamp("2024-01-02", tz="UTC"), 10_700.0)  # -10.8% from peak
    assert manager.drawdown_halt

    # Recovering equity does NOT clear it, and a new day does not either.
    manager.on_bar(pd.Timestamp("2024-01-03", tz="UTC"), 11_900.0)
    assert manager.drawdown_halt
    assert not manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-03", tz="UTC"),
                                portfolio=portfolio).allowed

    with pytest.raises(ValueError):
        manager.reset_drawdown_halt(acknowledged_by="")
    manager.reset_drawdown_halt(acknowledged_by="operator")
    assert not manager.drawdown_halt


def test_consecutive_losses_block_trading_and_a_win_resets_the_streak():
    cfg = RiskConfig(max_consecutive_losses=3, cooldown_minutes_after_loss=0,
                     cooldown_minutes_after_streak=0)
    manager = RiskManager(cfg, 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 10_000.0)

    for _ in range(3):
        manager.register_exit(make_trade(-50.0))
    assert manager.consecutive_losses == 3
    decision = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01 06:00", tz="UTC"),
                                portfolio=portfolio)
    assert not decision.allowed and "consecutive losses" in decision.reason

    manager.register_exit(make_trade(75.0))
    assert manager.consecutive_losses == 0
    assert manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01 07:00", tz="UTC"),
                            portfolio=portfolio).allowed


def test_cooldown_after_a_loss_blocks_immediate_re_entry():
    cfg = RiskConfig(cooldown_minutes_after_loss=30)
    manager = RiskManager(cfg, 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01 00:00", tz="UTC"), 10_000.0)
    manager.register_exit(make_trade(-50.0, when="2024-01-01 00:00"))

    blocked = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01 00:10", tz="UTC"),
                               portfolio=portfolio)
    assert not blocked.allowed and "cooldown" in blocked.reason
    allowed = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01 00:31", tz="UTC"),
                               portfolio=portfolio)
    assert allowed.allowed


def test_position_size_is_never_increased_after_losses():
    """The anti-martingale invariant, tested end to end."""
    cfg = RiskConfig(max_consecutive_losses=5, reduced_risk_multiplier=0.5,
                     cooldown_minutes_after_loss=0)
    manager = RiskManager(cfg, 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 10_000.0)

    multipliers = []
    for _ in range(4):
        decision = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
                                    portfolio=portfolio)
        if decision.allowed:
            multipliers.append(decision.risk_multiplier)
        manager.register_exit(make_trade(-50.0))
    assert multipliers == sorted(multipliers, reverse=True)
    assert all(m <= 1.0 for m in multipliers)


def test_drawdown_throttles_risk_before_it_halts_trading():
    cfg = RiskConfig(reduce_risk_at_drawdown_pct=5.0, reduced_risk_multiplier=0.5,
                     max_daily_loss_pct=2.0, max_weekly_loss_pct=20.0,
                     max_drawdown_pct=10.0)
    manager = RiskManager(cfg, 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 10_000.0)
    # The loss lands on a later day, so the daily limit is not what binds here.
    manager.on_bar(pd.Timestamp("2024-01-02", tz="UTC"), 9_400.0)  # 6% off the peak
    decision = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-02", tz="UTC"),
                                portfolio=portfolio)
    assert decision.allowed
    assert decision.risk_multiplier == 0.5
    assert decision.state == RiskState.YELLOW


def test_max_concurrent_positions_and_duplicate_symbol_are_blocked():
    manager = RiskManager(RiskConfig(max_concurrent_positions=2), 10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    portfolio.open_position(make_position("BTC/USDT"))

    same = manager.can_open(symbol="BTC/USDT", timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
                            portfolio=portfolio)
    assert not same.allowed and "already open" in same.reason

    portfolio.open_position(make_position("ETH/USDT"))
    third = manager.can_open(symbol="SOL/USDT", timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
                             portfolio=portfolio)
    assert not third.allowed and "concurrent" in third.reason


def test_max_trades_per_day_is_enforced():
    manager = RiskManager(RiskConfig(max_trades_per_day=2), 10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01", tz="UTC"), 10_000.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    for _ in range(2):
        manager.register_entry("X", pd.Timestamp("2024-01-01", tz="UTC"))
    decision = manager.can_open(symbol="X", timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
                                portfolio=portfolio)
    assert not decision.allowed and "max trades per day" in decision.reason


def test_risk_state_survives_serialisation_roundtrip():
    manager = RiskManager(RiskConfig(), 10_000.0)
    manager.on_bar(pd.Timestamp("2024-01-01 10:00", tz="UTC"), 9_800.0)
    manager.register_exit(make_trade(-100.0, when="2024-01-01 10:00"))
    restored = RiskManager.from_dict(RiskConfig(), manager.to_dict())
    assert restored.consecutive_losses == manager.consecutive_losses
    assert restored.peak_equity == manager.peak_equity
    assert restored.cooldown_until == manager.cooldown_until
    assert restored.trades_today == manager.trades_today


# -- portfolio ---------------------------------------------------------------------


def test_position_pnl_signs_are_correct_for_both_sides():
    long_pos = make_position(side=Side.LONG, entry=100.0)
    short_pos = make_position(side=Side.SHORT, entry=100.0, stop=105.0, target=95.0)
    assert long_pos.unrealised_pnl(110.0) == pytest.approx(10.0)
    assert long_pos.unrealised_pnl(90.0) == pytest.approx(-10.0)
    assert short_pos.unrealised_pnl(90.0) == pytest.approx(10.0)
    assert short_pos.unrealised_pnl(110.0) == pytest.approx(-10.0)


def test_open_risk_measures_distance_to_the_stop_and_never_goes_negative():
    position = make_position(entry=100.0, stop=95.0)
    assert position.open_risk(100.0) == pytest.approx(5.0)
    assert position.open_risk(120.0) == pytest.approx(25.0)  # further to fall
    assert position.open_risk(90.0) == 0.0  # already through the stop


def test_closing_a_trade_updates_cash_and_records_r_multiple():
    portfolio = Portfolio(initial_equity=10_000.0)
    position = make_position(qty=2.0, entry=100.0, stop=95.0)
    position.fees_paid = 1.0
    portfolio.open_position(position)
    assert portfolio.cash == pytest.approx(9_999.0)

    trade = portfolio.close_position(
        "BTC/USDT", exit_price=105.0, exit_time=pd.Timestamp("2024-01-02", tz="UTC"),
        fee=1.0, slippage_cost=0.5, reason="target", equity_before=10_000.0,
    )
    assert trade.gross_pnl == pytest.approx(10.0)
    assert trade.net_pnl == pytest.approx(8.0)      # 10 gross - 2 total fees
    assert trade.r_multiple == pytest.approx(8.0 / 10.0)  # risk = 5 * 2 units
    assert portfolio.cash == pytest.approx(10_008.0)
    assert not portfolio.has_position("BTC/USDT")


def test_scale_in_leg_keeps_aggregate_risk_accounting_honest():
    position = make_position(qty=1.0, entry=100.0, stop=95.0)
    position.add_leg(0.5, 98.0, fee=0.1, timestamp=pd.Timestamp("2024-01-01", tz="UTC"))
    assert position.quantity == pytest.approx(1.5)
    assert position.entry_price == pytest.approx((100.0 + 0.5 * 98.0) / 1.5)
    assert position.legs == 2
    assert position.initial_risk == pytest.approx(
        abs(position.entry_price - 95.0) * 1.5
    )


# -- gate / circuit breaker ----------------------------------------------------------


def test_gate_is_green_when_everything_is_healthy():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(data_age_seconds=10, spread_bps=2.0, book_depth_quote=500_000,
                            atr_ratio=1.0, bb_width_pct=0.4, recent_move_pct=0.2),
    )
    assert status.can_open and status.state == RiskState.GREEN
    assert "TRADING ENABLED" in status.describe()


def test_stale_data_blocks_new_entries():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(data_age_seconds=10_000, spread_bps=2.0,
                            book_depth_quote=500_000),
    )
    assert not status.can_open
    assert any("stale" in reason for reason in status.blocking)


def test_api_failure_and_unreconciled_state_block_entries():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(api_healthy=False, reconciled=False, spread_bps=2.0,
                            book_depth_quote=500_000),
    )
    assert not status.can_open
    assert len(status.blocking) >= 2


def test_clock_skew_blocks_entries():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(clock_skew_ms=9_000, spread_bps=2.0, book_depth_quote=500_000),
    )
    assert any("clock skew" in r for r in status.blocking)


def test_news_blackout_blocks_and_unavailable_news_fails_safe():
    gate = TradingGate(default_config())
    healthy = MarketHealth(spread_bps=2.0, book_depth_quote=500_000)

    blocked = gate.evaluate(timestamp=pd.Timestamp("2024-01-01", tz="UTC"), health=healthy,
                            news_blocked=True, news_reason="FOMC in 20 min")
    assert not blocked.can_open and "FOMC" in blocked.blocking[0]

    unavailable = gate.evaluate(timestamp=pd.Timestamp("2024-01-01", tz="UTC"), health=healthy,
                                news_available=False)
    assert not unavailable.can_open
    assert "fail-safe" in unavailable.blocking[0]


def test_circuit_breaker_trips_on_volatility_and_then_cools_down():
    cfg = default_config().circuit_breaker
    breaker = CircuitBreaker(cfg)
    t0 = pd.Timestamp("2024-01-01 00:00", tz="UTC")

    assert breaker.check(MarketHealth(atr_ratio=1.0), t0) == []
    tripped = breaker.check(MarketHealth(atr_ratio=3.0), t0)
    assert tripped and breaker.is_tripped

    # Conditions normalise but the cooldown keeps it blocked.
    still = breaker.check(MarketHealth(atr_ratio=1.0),
                          t0 + pd.Timedelta(minutes=10))
    assert still and "cooling down" in still[0]

    clear = breaker.check(MarketHealth(atr_ratio=1.0),
                          t0 + pd.Timedelta(minutes=cfg.cooldown_minutes + 1))
    assert clear == [] and not breaker.is_tripped


def test_circuit_breaker_trips_on_wide_spread_and_thin_book():
    breaker = CircuitBreaker(default_config().circuit_breaker)
    t0 = pd.Timestamp("2024-01-01", tz="UTC")
    reasons = breaker.check(MarketHealth(spread_bps=50.0, book_depth_quote=1_000.0), t0)
    assert any("spread" in r for r in reasons)
    assert any("depth" in r for r in reasons)


def test_gate_reports_yellow_for_warnings_only():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(spread_bps=7.0, book_depth_quote=500_000),  # above universe cap
        regime=Regime.WEAK_TREND,
    )
    assert status.state == RiskState.YELLOW
    assert status.can_open  # warnings reduce risk, they do not stop trading
    assert "REDUCED RISK" in status.describe()


def test_risk_halt_propagates_into_the_gate():
    gate = TradingGate(default_config())
    status = gate.evaluate(
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
        health=MarketHealth(spread_bps=2.0, book_depth_quote=500_000),
        risk_state=RiskState.RED, risk_reason="daily loss limit reached",
    )
    assert not status.can_open
    assert "daily loss limit reached" in status.blocking

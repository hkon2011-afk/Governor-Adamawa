"""Strategy-layer tests: regime classification, levels and signal generation."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from meanrev.config.schema import Regime, Side, default_config
from meanrev.data.synthetic import mean_reverting_series, trending_series
from meanrev.indicators.features import FeatureRow, build_feature_set
from meanrev.strategy.levels import PlanRejection, build_plan, build_stop, build_target
from meanrev.strategy.regime import classify
from meanrev.strategy.signals import SignalEngine


def make_row(**overrides) -> FeatureRow:
    """A well-formed feature row in a calm, range-bound state."""
    base = {
        # A confirmed long setup: the bar wicked below the lower band (98.0)
        # and closed back inside it, with the mean 1.7 points above.
        "open": 98.1, "high": 99.0, "low": 97.9, "close": 98.3, "volume": 1000.0,
        "bb_mid": 100.0, "bb_upper": 102.0, "bb_lower": 98.0, "bb_width": 0.04,
        "bb_width_pct": 0.4, "bb_pctb": 0.1, "rsi": 28.0, "rsi_prev": 25.0,
        "atr": 1.0, "atr_pct": 1.0, "atr_baseline": 1.0, "atr_ratio": 1.0,
        "adx": 15.0, "plus_di": 20.0, "minus_di": 22.0, "zscore": -2.2,
        "mean": 100.0, "std": 1.0, "vwap": 100.2, "ema_fast": 100.0,
        "ema_trend": 100.0, "ema_trend_slope": 0.05, "ema_distance_atr": -0.8,
        "roc": -0.5, "swing_high": 102.5, "swing_low": 97.5, "bull_candle": 1.0,
        "range_pct": 1.5,
        "c_rsi": 30.0, "c_adx": 16.0,
        "t_close": 100.0, "t_ema_trend": 100.0, "t_ema_trend_slope": 0.05,
        "t_ema_distance_atr": -0.5, "t_adx": 15.0, "t_atr": 1.2,
    }
    base.update(overrides)
    return FeatureRow(pd.Timestamp("2024-01-01", tz="UTC"), base)


# -- regime -----------------------------------------------------------------


def test_calm_market_classifies_as_range():
    assessment = classify(make_row(), default_config().regime)
    assert assessment.regime is Regime.RANGE
    assert assessment.is_tradeable
    assert assessment.allows(Side.LONG) and assessment.allows(Side.SHORT)


def test_atr_expansion_triggers_high_volatility():
    assessment = classify(make_row(atr_ratio=2.5), default_config().regime)
    assert assessment.regime is Regime.HIGH_VOLATILITY
    assert not assessment.allows(Side.LONG)


def test_band_width_blowout_triggers_high_volatility():
    assessment = classify(make_row(bb_width_pct=0.97), default_config().regime)
    assert assessment.regime is Regime.HIGH_VOLATILITY


def test_abnormal_move_triggers_high_volatility():
    assessment = classify(make_row(roc=-6.0), default_config().regime)
    assert assessment.regime is Regime.HIGH_VOLATILITY


def test_strong_bear_regime_blocks_longs():
    row = make_row(
        t_close=90.0, t_ema_trend=100.0, t_ema_trend_slope=-1.5,
        t_ema_distance_atr=-4.0, t_adx=35.0, adx=27.0,
    )
    assessment = classify(row, default_config().regime)
    assert assessment.regime is Regime.STRONG_BEAR
    assert not assessment.allows(Side.LONG)
    assert not assessment.allows(Side.SHORT)  # no fading a collapse in either direction


def test_strong_bull_regime_is_detected():
    row = make_row(
        t_close=110.0, t_ema_trend=100.0, t_ema_trend_slope=1.5,
        t_ema_distance_atr=4.0, t_adx=35.0,
    )
    assert classify(row, default_config().regime).regime is Regime.STRONG_BULL


def test_weak_trend_only_allows_aligned_side():
    row = make_row(adx=24.0, t_close=101.0, t_ema_trend=100.0)
    assessment = classify(row, default_config().regime)
    assert assessment.regime is Regime.WEAK_TREND
    assert assessment.allows(Side.LONG)      # drift is up -> long is aligned
    assert not assessment.allows(Side.SHORT)


def test_missing_features_yield_unknown_not_a_guess():
    row = FeatureRow(pd.Timestamp("2024-01-01", tz="UTC"), {"close": 100.0})
    assessment = classify(row, default_config().regime)
    assert assessment.regime is Regime.UNKNOWN
    assert not assessment.is_tradeable


def test_real_trending_series_is_rarely_classified_as_range():
    cfg = default_config()
    candles = trending_series(n=8000, drift_per_bar=0.0015, seed=4)
    features = build_feature_set({"15m": candles}, cfg.indicators, cfg.timeframes)
    tail = features.iloc[cfg.warmup_bars:]
    regimes = [classify(FeatureRow.from_frame(tail, i), cfg.regime).regime
               for i in range(0, len(tail), 25)]
    range_share = sum(r is Regime.RANGE for r in regimes) / len(regimes)
    assert range_share < 0.25


# -- levels ------------------------------------------------------------------


ENTRY = 98.3


def test_stop_is_always_on_the_protective_side():
    cfg = default_config().exit
    long_stop, _ = build_stop(Side.LONG, ENTRY, make_row(), cfg)
    short_stop, _ = build_stop(Side.SHORT, 101.7, make_row(), cfg)
    assert long_stop < ENTRY
    assert short_stop > 101.7


def test_widest_stop_mode_picks_the_furthest_candidate():
    row = make_row(swing_low=95.0, bb_lower=98.0)
    price, source = build_stop(Side.LONG, ENTRY, row, default_config().exit)
    # candidates: ATR 96.80, band 97.50, swing 94.75 -> the swing low is furthest
    assert price == pytest.approx(94.75)
    assert "swing" in source


def test_stop_distance_is_capped_in_atr_units():
    row = make_row(swing_low=50.0, bb_lower=60.0)
    cfg = default_config().exit
    price, source = build_stop(Side.LONG, ENTRY, row, cfg)
    assert price == pytest.approx(ENTRY - cfg.max_stop_atr * row.get("atr"))
    assert "capped" in source


def test_minimum_stop_distance_is_enforced():
    row = make_row(atr=10.0, swing_low=ENTRY - 0.01, bb_lower=ENTRY - 0.01)
    cfg = default_config().exit.__class__(stop_mode="swing", stop_swing_buffer_atr=0.0)
    price, source = build_stop(Side.LONG, ENTRY, row, cfg)
    assert ENTRY - price >= 0.35 * 10.0 - 1e-9
    assert "min" in source


def test_conservative_target_takes_the_nearest_mean_estimate():
    row = make_row(bb_mid=101.0, mean=100.0, vwap=100.5)
    cfg = default_config().exit.__class__(tp_atr_mult=5.0)  # push the ATR target out
    price, source = build_target(Side.LONG, ENTRY, row, cfg)
    assert source.endswith("rolling_mean")  # 100.0 is the nearest estimate above entry
    assert price < 100.0  # shrunk slightly inside the mean


def test_target_rejected_when_no_mean_lies_ahead():
    row = make_row(bb_mid=97.0, mean=97.0, vwap=97.0)
    cfg = default_config().exit.__class__(take_profit_mode="conservative", tp_atr_mult=0.0)
    assert build_target(Side.LONG, ENTRY, row, cfg) is None


def test_plan_rejects_geometry_needing_an_implausible_win_rate():
    cfg = default_config()
    # Mean sits just above the entry while the stop stays structural: the trade
    # would need a ~95% hit rate to break even.
    row = make_row(bb_mid=98.45, mean=98.45, vwap=98.45)
    exit_cfg = cfg.exit.__class__(take_profit_mode="rolling_mean", tp_shrink_atr=0.0)
    plan = build_plan(Side.LONG, ENTRY, row, exit_cfg, cfg.entry, cfg.costs)
    assert isinstance(plan, PlanRejection)
    assert plan.code in ("reward_risk", "breakeven_win_rate", "insufficient_edge")


def test_plan_rejects_edge_smaller_than_costs():
    cfg = default_config().replace(**{"costs.taker_fee_bps": 60.0,
                                      "entry.min_net_edge_bps": 20.0})
    plan = build_plan(Side.LONG, ENTRY, make_row(), cfg.exit, cfg.entry, cfg.costs)
    assert isinstance(plan, PlanRejection)
    assert plan.code in ("insufficient_edge", "breakeven_win_rate")


def test_valid_plan_has_coherent_geometry():
    cfg = default_config()
    plan = build_plan(Side.LONG, ENTRY, make_row(), cfg.exit, cfg.entry, cfg.costs)
    assert not isinstance(plan, PlanRejection)
    assert plan.stop_price < plan.entry_price < plan.target_price
    assert plan.reward_risk >= cfg.entry.min_reward_risk
    assert plan.expected_net_bps >= cfg.entry.min_net_edge_bps
    assert plan.breakeven_win_rate <= cfg.entry.max_breakeven_win_rate


def test_breakeven_win_rate_reflects_costs():
    cfg = default_config()
    cheap = build_plan(Side.LONG, ENTRY, make_row(), cfg.exit, cfg.entry,
                       cfg.costs.__class__(taker_fee_bps=0.0, spread_bps=0.0,
                                           slippage_bps=0.0))
    dear = build_plan(Side.LONG, ENTRY, make_row(), cfg.exit, cfg.entry, cfg.costs)
    assert dear.breakeven_win_rate > cheap.breakeven_win_rate


# -- signals -------------------------------------------------------------------


def test_signal_accepted_when_every_condition_agrees():
    cfg = default_config().replace(**{"entry.confirmation": "none"})
    engine = SignalEngine(cfg)
    row = make_row(low=97.5)  # wicked below the lower band
    result = engine.evaluate("BTC/USDT", row, history=[], allowed_sides=[Side.LONG])
    assert result.accepted, [str(r) for r in result.rejections]
    assert result.signal.side is Side.LONG
    assert "RSI" in result.signal.reason


def test_deviation_may_come_from_the_touch_window_not_only_the_entry_bar():
    """The bug this guards: z <= -2 and 'closed back inside the band' are
    mutually exclusive on the same bar when bb_period == zscore_period."""
    cfg = default_config()  # confirmation = close_back_inside
    engine = SignalEngine(cfg)
    touch = make_row(low=97.0, close=97.4, zscore=-2.6, rsi=27.0)
    confirm = make_row(low=97.9, close=98.3, zscore=-1.7, rsi=33.0, rsi_prev=27.0)
    result = engine.evaluate(
        "BTC/USDT", confirm, history=[touch], prev=touch, allowed_sides=[Side.LONG]
    )
    assert result.accepted, [str(r) for r in result.rejections]


def test_signal_rejected_in_a_strong_trend():
    engine = SignalEngine(default_config())
    row = make_row(
        low=97.5, t_close=88.0, t_ema_trend=100.0, t_ema_trend_slope=-2.0,
        t_ema_distance_atr=-5.0, t_adx=40.0, adx=30.0,
    )
    result = engine.evaluate("BTC/USDT", row, allowed_sides=[Side.LONG])
    assert not result.accepted
    assert any(r.code == "regime" for r in result.rejections)


def test_signal_rejected_without_band_touch():
    cfg = default_config().replace(**{"entry.confirmation": "none"})
    engine = SignalEngine(cfg)
    row = make_row(low=98.6)  # never reached the 98.0 band
    result = engine.evaluate("BTC/USDT", row, allowed_sides=[Side.LONG])
    assert any(r.code == "no_band_touch" for r in result.rejections)


def test_confirmation_modes_change_the_outcome():
    row = make_row(low=97.5, close=97.9, open=98.5, rsi=27.0, rsi_prev=29.0)
    none_engine = SignalEngine(default_config().replace(**{"entry.confirmation": "none"}))
    strict_engine = SignalEngine(default_config().replace(**{"entry.confirmation": "strict"}))
    assert none_engine.evaluate("X", row, allowed_sides=[Side.LONG]).accepted
    strict = strict_engine.evaluate("X", row, allowed_sides=[Side.LONG])
    assert not strict.accepted
    assert any(r.code == "unconfirmed" for r in strict.rejections)


def test_short_signal_mirrors_the_long_logic():
    cfg = default_config().replace(**{"entry.confirmation": "none"})
    engine = SignalEngine(cfg)
    row = make_row(
        open=101.9, high=102.5, low=101.4, close=101.7, rsi=72.0, rsi_prev=75.0,
        zscore=2.3, ema_distance_atr=0.8, t_ema_distance_atr=0.5, bb_pctb=0.95,
    )
    result = engine.evaluate("BTC/USDT", row, allowed_sides=[Side.SHORT])
    assert result.accepted, [str(r) for r in result.rejections]
    assert result.signal.side is Side.SHORT
    assert result.signal.plan.stop_price > result.signal.plan.entry_price


def test_shorts_can_be_disabled():
    cfg = default_config().replace(**{"entry.allow_shorts": False,
                                      "entry.confirmation": "none"})
    engine = SignalEngine(cfg)
    row = make_row(high=102.5, close=101.7, rsi=72.0, zscore=2.3)
    result = engine.evaluate("BTC/USDT", row)
    assert not result.accepted


def test_rejections_carry_machine_readable_codes():
    engine = SignalEngine(default_config())
    result = engine.evaluate("BTC/USDT", make_row(rsi=55.0, zscore=0.1, low=99.0),
                             allowed_sides=[Side.LONG])
    codes = {r.code for r in result.rejections}
    assert {"rsi", "zscore"} <= codes
    assert all(isinstance(str(r), str) and r.detail for r in result.rejections)


def test_signal_snapshot_contains_the_required_audit_fields():
    cfg = default_config().replace(**{"entry.confirmation": "none"})
    signal = SignalEngine(cfg).evaluate(
        "BTC/USDT", make_row(low=97.5), allowed_sides=[Side.LONG]
    ).signal
    snapshot = signal.snapshot()
    for key in ("rsi", "bb_upper", "bb_mid", "bb_lower", "atr", "adx", "zscore",
                "ema_trend", "regime", "stop_source", "target_source"):
        assert key in snapshot

"""Strategy, filter and market-context tests.

Two things are worth asserting about a conservative strategy, and the second is
the one people forget:

1. it **does** trade when everything lines up, and
2. it **refuses** to trade when anything important does not.

A strategy that never fires passes every "no bad trades" test trivially, so
each rejection test here is paired with a positive control.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from btcbot.config import StrategySettings
from btcbot.core.enums import Side, SignalKind, Timeframe
from btcbot.core.exceptions import DataIntegrityError, InsufficientData
from btcbot.data.candles import CandleSeries
from btcbot.data.resample import aggregate, bucket_start, infer_interval_ms
from btcbot.data.synthetic import generate_flat, generate_trending
from btcbot.strategy.confluence import ConfluenceStrategy
from btcbot.strategy.context import (
    MarketContext,
    TimeframeIndicators,
    Trend,
    build_view,
)
from btcbot.strategy.filters import MarketFilter, parse_news_times
from tests.conftest import make_candle

NOW = datetime(2024, 6, 5, 14, 0, tzinfo=UTC)

# A 200-period EMA on the 4H timeframe needs 200 four-hour bars to warm up,
# which is 200 * 16 = 3200 fifteen-minute bars (~33 days). Any fixture that
# builds a full multi-timeframe context must therefore be comfortably longer
# than that, or the 4H view raises InsufficientData.
MTF_WARMUP_BARS = 6000


def build_ctx(candles, cfg: StrategySettings, index: int = -1) -> MarketContext:
    """Assemble a context from 15m candles by aggregating the higher timeframes."""
    source_ms = infer_interval_ms(candles)
    entry = TimeframeIndicators(
        CandleSeries.from_candles(candles, "BTCUSDT", "15m"), cfg, "15m"
    )
    mtf_bars = aggregate(candles, cfg.mtf_trend, source_ms)
    htf_bars = aggregate(candles, cfg.htf_trend, source_ms)
    mtf = TimeframeIndicators(
        CandleSeries.from_candles(mtf_bars, "BTCUSDT", "1h"), cfg, "1h"
    )
    htf = TimeframeIndicators(
        CandleSeries.from_candles(htf_bars, "BTCUSDT", "4h"), cfg, "4h"
    )
    return MarketContext(
        symbol="BTCUSDT",
        htf=htf.view_at(-1), mtf=mtf.view_at(-1), entry=entry.view_at(index),
    )


class TestTrendClassification:
    def test_uptrend_reads_bull(self, strategy_cfg):
        candles = generate_trending(1500, direction=1, seed=11, strength=0.002, noise=0.001)
        view = build_view(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        assert view.trend is Trend.BULL

    def test_downtrend_reads_bear(self, strategy_cfg):
        candles = generate_trending(1500, direction=-1, seed=12, strength=0.002, noise=0.001)
        view = build_view(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        assert view.trend is Trend.BEAR

    def test_flat_market_registers_no_trend_strength(self, strategy_cfg):
        """A dead market must fail the ADX gate.

        Note it is deliberately NOT asserted that `trend` is NEUTRAL here. On a
        flat series the EMA stack is decided by noise and can land either way;
        that is exactly why trend direction alone never authorises a trade and
        the ADX floor exists as a separate, non-overridable veto.
        """
        candles = generate_flat(1500, seed=13)
        view = build_view(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        assert view.adx < strategy_cfg.min_adx

    def test_disagreeing_timeframes_give_no_bias(self, strategy_cfg):
        up = generate_trending(1500, direction=1, seed=14, strength=0.002, noise=0.001)
        down = generate_trending(1500, direction=-1, seed=15, strength=0.002, noise=0.001)
        htf = build_view(CandleSeries.from_candles(up), strategy_cfg, "4h")
        mtf = build_view(CandleSeries.from_candles(down), strategy_cfg, "1h")
        ctx = MarketContext("BTCUSDT", htf=htf, mtf=mtf, entry=htf)
        assert ctx.aligned_trend is Trend.NEUTRAL

    def test_agreeing_timeframes_pass_the_bias_through(self, strategy_cfg):
        up = generate_trending(1500, direction=1, seed=16, strength=0.002, noise=0.001)
        view = build_view(CandleSeries.from_candles(up), strategy_cfg, "4h")
        ctx = MarketContext("BTCUSDT", htf=view, mtf=view, entry=view)
        assert ctx.aligned_trend is Trend.BULL


class TestLookAheadSafety:
    def test_view_only_uses_bars_up_to_the_index(self, strategy_cfg):
        """The definitive look-ahead check.

        A view built at bar i over the full series must be byte-identical to one
        built at the last bar of a series truncated at i. If future bars leaked
        into any indicator, these would differ.
        """
        candles = generate_trending(900, direction=1, seed=21)
        cfg = strategy_cfg
        full = TimeframeIndicators(CandleSeries.from_candles(candles), cfg, "15m")
        index = 700
        truncated = TimeframeIndicators(
            CandleSeries.from_candles(candles[: index + 1]), cfg, "15m"
        )

        a = full.view_at(index)
        b = truncated.view_at(-1)

        assert a.close == b.close
        assert a.ema_fast == pytest.approx(b.ema_fast)
        assert a.ema_slow == pytest.approx(b.ema_slow)
        assert a.rsi == pytest.approx(b.rsi)
        assert a.atr == pytest.approx(b.atr)
        assert a.adx == pytest.approx(b.adx)
        assert a.macd_hist == pytest.approx(b.macd_hist)
        assert a.volume_ratio == pytest.approx(b.volume_ratio)
        assert [lv.price for lv in a.supports] == pytest.approx(
            [lv.price for lv in b.supports]
        )
        assert [lv.price for lv in a.resistances] == pytest.approx(
            [lv.price for lv in b.resistances]
        )

    def test_pivots_are_withheld_until_confirmed(self, strategy_cfg):
        """A swing high cannot be used before `lookback` bars have printed after it."""
        candles = generate_trending(600, direction=1, seed=22)
        ind = TimeframeIndicators(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        index = 400
        view = ind.view_at(index)
        cutoff = index - strategy_cfg.swing_lookback
        for level in view.supports + view.resistances:
            assert level.last_touch_index <= cutoff

    def test_trend_at_matches_the_full_view(self, strategy_cfg):
        candles = generate_trending(900, direction=1, seed=23, strength=0.0006)
        ind = TimeframeIndicators(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        for index in (400, 600, 800):
            assert ind.trend_at(index) is ind.view_at(index).trend

    def test_warmup_is_enforced(self, strategy_cfg):
        candles = generate_trending(400, direction=1, seed=24)
        ind = TimeframeIndicators(CandleSeries.from_candles(candles), strategy_cfg, "15m")
        with pytest.raises(InsufficientData):
            ind.view_at(5)


class TestMarketFilters:
    def test_ranging_market_is_blocked_by_adx(self, strategy_cfg):
        candles = generate_flat(MTF_WARMUP_BARS, seed=31)
        ctx = build_ctx(candles, strategy_cfg)
        result = MarketFilter(strategy_cfg).evaluate(ctx, NOW)
        assert not result.passed

    def test_low_liquidity_hour_is_blocked(self, strategy_cfg):
        cfg = strategy_cfg.model_copy(
            update={"avoid_low_liquidity_hours": True, "low_liquidity_hours_utc": [3]}
        )
        ok, detail = MarketFilter(cfg).check_session(datetime(2024, 6, 5, 3, 30, tzinfo=UTC))
        assert not ok and "low-liquidity" in detail

    def test_normal_hour_passes(self, strategy_cfg):
        cfg = strategy_cfg.model_copy(update={"low_liquidity_hours_utc": [3]})
        assert MarketFilter(cfg).check_session(datetime(2024, 6, 5, 14, 0, tzinfo=UTC))[0]

    def test_news_blackout_window(self, strategy_cfg):
        cfg = strategy_cfg.model_copy(update={
            "news_times_utc": ["2024-06-05T12:30:00Z"],
            "news_blackout_minutes_before": 30,
            "news_blackout_minutes_after": 15,
        })
        f = MarketFilter(cfg)
        assert not f.check_news_blackout(datetime(2024, 6, 5, 12, 15, tzinfo=UTC))[0]
        assert not f.check_news_blackout(datetime(2024, 6, 5, 12, 40, tzinfo=UTC))[0]
        assert f.check_news_blackout(datetime(2024, 6, 5, 11, 30, tzinfo=UTC))[0]
        assert f.check_news_blackout(datetime(2024, 6, 5, 13, 30, tzinfo=UTC))[0]

    def test_unparseable_news_time_is_skipped_not_fatal(self):
        assert parse_news_times(["not-a-date", "2024-01-01T00:00:00Z"]) != []

    def test_naive_news_time_is_treated_as_utc(self):
        parsed = parse_news_times(["2024-01-01T00:00:00"])
        assert parsed[0].tzinfo is not None

    def test_wide_spread_is_blocked(self, strategy_cfg):
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=32, strength=0.0012)
        ctx = build_ctx(candles, strategy_cfg)
        ctx.spread_pct = 0.01
        assert not MarketFilter(strategy_cfg).check_spread(ctx)[0]

    def test_unknown_spread_does_not_block(self, strategy_cfg):
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=33, strength=0.0012)
        ctx = build_ctx(candles, strategy_cfg)
        ctx.spread_pct = 0.0
        assert MarketFilter(strategy_cfg).check_spread(ctx)[0]

    def test_volatility_floor_and_ceiling(self, strategy_cfg):
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=34, strength=0.0012)
        ctx = build_ctx(candles, strategy_cfg)
        f = MarketFilter(strategy_cfg.model_copy(update={"min_atr_pct": 0.5}))
        assert not f.check_volatility_band(ctx)[0]
        f2 = MarketFilter(
            strategy_cfg.model_copy(update={"max_atr_pct": 1e-6, "min_atr_pct": 1e-9})
        )
        assert not f2.check_volatility_band(ctx)[0]

    def test_all_failures_are_collected(self, strategy_cfg):
        candles = generate_flat(MTF_WARMUP_BARS, seed=35)
        result = MarketFilter(strategy_cfg).evaluate(build_ctx(candles, strategy_cfg), NOW)
        assert len(result.reasons) >= 1
        assert result.rejection


class TestConfluenceStrategy:
    def test_flat_market_produces_no_signal(self, strategy_cfg, risk_cfg):
        candles = generate_flat(MTF_WARMUP_BARS, seed=41)
        signal = ConfluenceStrategy(strategy_cfg, risk_cfg).evaluate(
            build_ctx(candles, strategy_cfg), NOW
        )
        assert signal.kind is SignalKind.NONE
        assert signal.rejected_by

    def test_shorts_are_refused_on_spot(self, strategy_cfg, risk_cfg):
        cfg = strategy_cfg.model_copy(update={"allow_shorts": False})
        candles = generate_trending(MTF_WARMUP_BARS, direction=-1, seed=42, strength=0.002, noise=0.001)
        signal = ConfluenceStrategy(cfg, risk_cfg).evaluate(build_ctx(candles, cfg), NOW)
        assert signal.kind is SignalKind.NONE

    def test_a_signal_is_fully_specified(self, strategy_cfg, risk_cfg):
        """Scan a clean uptrend; every signal produced must be internally consistent."""
        cfg = strategy_cfg
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=43, strength=0.0012, noise=0.002)
        strategy = ConfluenceStrategy(cfg, risk_cfg)

        source_ms = infer_interval_ms(candles)
        entry = TimeframeIndicators(CandleSeries.from_candles(candles), cfg, "15m")
        mtf = TimeframeIndicators(
            CandleSeries.from_candles(aggregate(candles, cfg.mtf_trend, source_ms)), cfg, "1h"
        )
        htf = TimeframeIndicators(
            CandleSeries.from_candles(aggregate(candles, cfg.htf_trend, source_ms)), cfg, "4h"
        )

        found = 0
        for i in range(entry.min_bars + 10, entry.n):
            hi, mi = htf.n - 1, mtf.n - 1
            if hi < htf.min_bars or mi < mtf.min_bars:
                continue
            ctx = MarketContext(
                "BTCUSDT", htf=htf.view_at(hi), mtf=mtf.view_at(mi), entry=entry.view_at(i)
            )
            signal = strategy.evaluate(ctx, ctx.timestamp)
            if not signal.is_actionable:
                continue
            found += 1
            assert signal.side is Side.LONG
            assert signal.stop_loss < signal.price, "a long stop must sit below entry"
            assert signal.take_profits[-1] > signal.price
            assert signal.score >= strategy.required_conditions
            assert signal.reward_risk >= risk_cfg.min_reward_risk
            assert signal.take_profits == sorted(signal.take_profits)

        assert found > 0, "the strategy must fire at least once in a clean uptrend"

    def test_min_conditions_is_clamped_to_what_is_enabled(self, risk_cfg):
        cfg = StrategySettings(
            _env_file=None, min_conditions=12, use_vwap=False, use_bollinger=False
        )
        strategy = ConfluenceStrategy(cfg, risk_cfg)
        assert strategy.required_conditions == 8

    def test_rejection_records_the_reason(self, strategy_cfg, risk_cfg):
        candles = generate_flat(MTF_WARMUP_BARS, seed=44)
        signal = ConfluenceStrategy(strategy_cfg, risk_cfg).evaluate(
            build_ctx(candles, strategy_cfg), NOW
        )
        assert signal.rejected_by is not None
        assert "filters" in signal.meta

    def test_stop_respects_structure_and_atr(self, strategy_cfg, risk_cfg):
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=45, strength=0.0012)
        ctx = build_ctx(candles, strategy_cfg)
        strategy = ConfluenceStrategy(strategy_cfg, risk_cfg)
        stop = strategy.compute_stop(ctx, Side.LONG)
        atr_distance = risk_cfg.atr_stop_multiplier * ctx.entry.atr
        assert stop < ctx.price
        # Never tighter than the ATR stop, never absurdly wider than it.
        assert ctx.price - stop >= atr_distance - 1e-6
        assert ctx.price - stop <= atr_distance * 1.5 + 1e-6

    def test_targets_are_monotonic(self, strategy_cfg, risk_cfg):
        candles = generate_trending(MTF_WARMUP_BARS, direction=1, seed=46, strength=0.0012)
        ctx = build_ctx(candles, strategy_cfg)
        strategy = ConfluenceStrategy(strategy_cfg, risk_cfg)
        stop = strategy.compute_stop(ctx, Side.LONG)
        targets = strategy.compute_targets(ctx, Side.LONG, ctx.price, stop)
        assert targets == sorted(targets)
        assert all(t > ctx.price for t in targets)

    def test_trend_flip_triggers_exit(self, strategy_cfg, risk_cfg):
        up = generate_trending(1500, direction=1, seed=47, strength=0.002, noise=0.001)
        down = generate_trending(1500, direction=-1, seed=48, strength=0.002, noise=0.001)
        bear_view = build_view(CandleSeries.from_candles(down), strategy_cfg, "4h")
        bull_view = build_view(CandleSeries.from_candles(up), strategy_cfg, "4h")
        strategy = ConfluenceStrategy(strategy_cfg, risk_cfg)

        bear_ctx = MarketContext("BTCUSDT", htf=bear_view, mtf=bear_view, entry=bear_view)
        assert strategy.should_exit_on_trend_flip(bear_ctx, Side.LONG)

        bull_ctx = MarketContext("BTCUSDT", htf=bull_view, mtf=bull_view, entry=bull_view)
        assert not strategy.should_exit_on_trend_flip(bull_ctx, Side.LONG)


class TestCandleSeries:
    def test_rejects_out_of_order_candles(self):
        series = CandleSeries()
        series.append(make_candle(open_time=1000))
        with pytest.raises(DataIntegrityError):
            series.append(make_candle(open_time=500))

    def test_upsert_updates_the_forming_bar(self):
        series = CandleSeries()
        series.upsert(make_candle(open_time=0, close=100.0, is_closed=False))
        closed = series.upsert(make_candle(open_time=0, close=105.0, is_closed=False))
        assert len(series) == 1
        assert series.last.close == 105.0
        assert closed is False

    def test_upsert_reports_a_bar_closing(self):
        series = CandleSeries()
        series.upsert(make_candle(open_time=0, is_closed=False))
        assert series.upsert(make_candle(open_time=0, is_closed=True)) is True

    def test_late_frames_are_ignored(self):
        series = CandleSeries()
        series.append(make_candle(open_time=900_000))
        assert series.upsert(make_candle(open_time=0)) is False
        assert len(series) == 1

    def test_maxlen_bounds_memory(self):
        series = CandleSeries(maxlen=10)
        for i in range(50):
            series.append(make_candle(open_time=i * 900_000))
        assert len(series) == 10

    def test_arrays_stay_in_sync_after_writes(self):
        series = CandleSeries()
        series.append(make_candle(open_time=0, close=100.0))
        assert series.close[-1] == 100.0
        series.append(make_candle(open_time=900_000, close=200.0))
        assert series.close[-1] == 200.0, "the cached array must be invalidated on write"

    def test_gap_detection(self):
        series = CandleSeries(interval_ms=900_000)
        series.append(make_candle(open_time=0))
        series.append(make_candle(open_time=900_000))
        series.append(make_candle(open_time=900_000 * 5))  # gap
        assert len(series.find_gaps()) == 1

    def test_last_closed_skips_the_forming_bar(self):
        series = CandleSeries()
        series.append(make_candle(open_time=0, close=100.0))
        series.append(make_candle(open_time=900_000, close=200.0, is_closed=False))
        assert series.last_closed.close == 100.0
        assert series.last.close == 200.0


class TestResampling:
    def test_bucket_alignment_is_epoch_anchored(self):
        hour = 3_600_000
        assert bucket_start(hour + 1234, hour) == hour
        assert bucket_start(0, hour) == 0

    def test_four_15m_bars_make_one_hour(self):
        candles = [make_candle(open_time=i * 900_000, high=100 + i, low=90 - i)
                   for i in range(8)]
        hourly = aggregate(candles, Timeframe.H1, 900_000)
        assert len(hourly) == 2
        assert hourly[0].high == max(c.high for c in candles[:4])
        assert hourly[0].low == min(c.low for c in candles[:4])
        assert hourly[0].open == candles[0].open
        assert hourly[0].close == candles[3].close
        assert hourly[0].volume == pytest.approx(sum(c.volume for c in candles[:4]))

    def test_incomplete_buckets_are_dropped_in_strict_mode(self):
        candles = [make_candle(open_time=i * 900_000) for i in range(6)]  # 1.5 hours
        assert len(aggregate(candles, Timeframe.H1, 900_000, strict=True)) == 1

    def test_incomplete_buckets_are_kept_when_not_strict(self):
        candles = [make_candle(open_time=i * 900_000) for i in range(6)]
        assert len(aggregate(candles, Timeframe.H1, 900_000, strict=False)) == 2

    def test_cannot_aggregate_downwards(self):
        candles = [make_candle(open_time=i * 3_600_000) for i in range(4)]
        with pytest.raises(ValueError):
            aggregate(candles, Timeframe.M15, 3_600_000)

    def test_interval_inference_ignores_gaps(self):
        candles = [make_candle(open_time=t) for t in
                   (0, 900_000, 1_800_000, 2_700_000, 90_000_000)]
        assert infer_interval_ms(candles) == 900_000

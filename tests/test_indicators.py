"""Indicator correctness tests.

Where possible these check against values computed by hand from the published
formula, not against another library. Testing one implementation against
another only proves they agree, which is worthless if both are wrong.
"""

from __future__ import annotations

import numpy as np
import pytest

from btcbot.core.enums import Side
from btcbot.core.exceptions import InsufficientData
from btcbot.indicators import core as ind
from btcbot.indicators import structure as struct


class TestMovingAverages:
    def test_sma_matches_manual_mean(self):
        values = np.arange(1.0, 11.0)  # 1..10
        result = ind.sma(values, 3)
        assert np.isnan(result[:2]).all(), "warm-up must be NaN"
        assert result[2] == pytest.approx(2.0)  # (1+2+3)/3
        assert result[9] == pytest.approx(9.0)  # (8+9+10)/3

    def test_sma_length_matches_input(self):
        values = np.arange(50.0)
        assert ind.sma(values, 10).size == values.size

    def test_sma_insufficient_data_is_all_nan(self):
        assert np.isnan(ind.sma([1.0, 2.0], 5)).all()

    def test_ema_seeds_with_sma(self):
        """The first EMA value must equal the SMA of the first `period` values."""
        values = np.array([10.0, 12.0, 14.0, 16.0, 18.0, 20.0])
        result = ind.ema(values, 3)
        assert result[2] == pytest.approx(12.0)  # (10+12+14)/3

    def test_ema_recursion(self):
        """Each subsequent value follows alpha*price + (1-alpha)*prev."""
        values = np.array([10.0, 12.0, 14.0, 16.0])
        result = ind.ema(values, 3)
        alpha = 2 / 4
        assert result[3] == pytest.approx(alpha * 16.0 + (1 - alpha) * 12.0)

    def test_ema_of_constant_series_is_that_constant(self):
        result = ind.ema(np.full(60, 42.0), 20)
        assert result[-1] == pytest.approx(42.0)

    def test_wilder_smooth_recursion(self):
        values = np.array([2.0, 4.0, 6.0, 8.0])
        result = ind.wilder_smooth(values, 3)
        assert result[2] == pytest.approx(4.0)  # (2+4+6)/3
        assert result[3] == pytest.approx((4.0 * 2 + 8.0) / 3)


class TestRSI:
    def test_all_gains_gives_100(self):
        """A series that only ever rises has no average loss -> RSI 100."""
        values = np.arange(1.0, 40.0)
        assert ind.rsi(values, 14)[-1] == pytest.approx(100.0)

    def test_all_losses_gives_0(self):
        values = np.arange(40.0, 1.0, -1.0)
        assert ind.rsi(values, 14)[-1] == pytest.approx(0.0)

    def test_flat_series_gives_50(self):
        """No movement in either direction is neutral, not a divide-by-zero."""
        assert ind.rsi(np.full(40, 100.0), 14)[-1] == pytest.approx(50.0)

    def test_bounded_0_to_100(self, rng):
        values = 100 + np.cumsum(rng.standard_normal(500))
        result = ind.rsi(values, 14)
        finite = result[np.isfinite(result)]
        assert finite.min() >= 0.0
        assert finite.max() <= 100.0

    def test_alignment_with_input(self):
        values = 100 + np.cumsum(np.random.default_rng(0).standard_normal(100))
        assert ind.rsi(values, 14).size == values.size

    def test_known_value(self):
        """Wilder's own worked example: alternating gains of 1 then a drop."""
        # 14 up-moves of 1 followed by one down-move of 1.
        values = np.concatenate([np.arange(0.0, 15.0), np.array([13.0])])
        result = ind.rsi(values, 14)
        # avg_gain after 14 rises = 1.0; the drop makes avg_loss = 1/14.
        expected_gain = 1.0 * 13 / 14
        expected_loss = 1.0 / 14
        expected = 100 - 100 / (1 + expected_gain / expected_loss)
        assert result[-1] == pytest.approx(expected, rel=1e-6)


class TestMACD:
    def test_line_is_fast_minus_slow_ema(self):
        values = 100 + np.cumsum(np.random.default_rng(3).standard_normal(200))
        macd_line, _, _ = ind.macd(values, 12, 26, 9)
        expected = ind.ema(values, 12) - ind.ema(values, 26)
        np.testing.assert_allclose(
            macd_line[~np.isnan(macd_line)], expected[~np.isnan(expected)], rtol=1e-10
        )

    def test_histogram_is_line_minus_signal(self):
        values = 100 + np.cumsum(np.random.default_rng(4).standard_normal(200))
        line, signal, hist = ind.macd(values)
        valid = ~np.isnan(hist)
        np.testing.assert_allclose(hist[valid], (line - signal)[valid], rtol=1e-10)

    def test_signal_is_defined_after_warmup(self):
        values = 100 + np.cumsum(np.random.default_rng(5).standard_normal(200))
        _, signal, _ = ind.macd(values)
        assert np.isfinite(signal[-1])

    def test_rising_series_gives_positive_macd(self):
        values = np.arange(100.0, 300.0)
        line, _, _ = ind.macd(values)
        assert line[-1] > 0


class TestATR:
    def test_true_range_uses_previous_close(self):
        high = np.array([10.0, 12.0])
        low = np.array([8.0, 11.0])
        close = np.array([9.0, 11.5])
        tr = ind.true_range(high, low, close)
        assert tr[0] == pytest.approx(2.0)  # first bar: high - low
        # max(12-11, |12-9|, |11-9|) = 3
        assert tr[1] == pytest.approx(3.0)

    def test_atr_of_constant_range(self):
        n = 60
        high = np.full(n, 101.0)
        low = np.full(n, 99.0)
        close = np.full(n, 100.0)
        assert ind.atr(high, low, close, 14)[-1] == pytest.approx(2.0, rel=1e-6)

    def test_atr_is_never_negative(self, rng):
        close = 100 + np.cumsum(rng.standard_normal(300))
        high, low = close + 1.0, close - 1.0
        result = ind.atr(high, low, close, 14)
        assert np.nanmin(result) >= 0

    def test_atr_percent_scales_by_price(self):
        n = 60
        close = np.full(n, 200.0)
        result = ind.atr_percent(np.full(n, 202.0), np.full(n, 198.0), close, 14)
        assert result[-1] == pytest.approx(4.0 / 200.0, rel=1e-6)

    def test_mismatched_lengths_raise(self):
        with pytest.raises(ValueError):
            ind.true_range([1.0, 2.0], [1.0], [1.0, 2.0])


class TestBollinger:
    def test_bands_straddle_the_middle(self, rng):
        values = 100 + rng.standard_normal(100)
        upper, middle, lower = ind.bollinger_bands(values, 20, 2.0)
        assert upper[-1] > middle[-1] > lower[-1]

    def test_constant_series_collapses_the_bands(self):
        upper, middle, lower = ind.bollinger_bands(np.full(50, 100.0), 20, 2.0)
        assert upper[-1] == pytest.approx(100.0)
        assert lower[-1] == pytest.approx(100.0)

    def test_width_is_two_std_each_side(self):
        values = np.array([1.0, 2.0, 3.0, 4.0, 5.0] * 10)
        upper, middle, lower = ind.bollinger_bands(values, 5, 2.0)
        window = values[-5:]
        assert upper[-1] - middle[-1] == pytest.approx(2 * window.std(ddof=0))


class TestADX:
    def test_strong_uptrend_gives_high_adx(self):
        n = 200
        close = np.arange(100.0, 100.0 + n)
        high, low = close + 0.5, close - 0.5
        adx, plus_di, minus_di = ind.adx(high, low, close, 14)
        assert adx[-1] > 40, "a clean linear uptrend must register as strongly trending"
        assert plus_di[-1] > minus_di[-1]

    def test_choppy_market_gives_low_adx(self):
        n = 300
        base = np.tile([100.0, 100.5], n // 2)
        adx, _, _ = ind.adx(base + 0.5, base - 0.5, base, 14)
        assert np.nanmax(adx[-50:]) < 40

    def test_downtrend_flips_di(self):
        n = 200
        close = np.arange(300.0, 300.0 - n, -1.0)
        adx, plus_di, minus_di = ind.adx(close + 0.5, close - 0.5, close, 14)
        assert minus_di[-1] > plus_di[-1]

    def test_short_series_returns_nan(self):
        adx, _, _ = ind.adx(np.arange(10.0), np.arange(10.0), np.arange(10.0), 14)
        assert np.isnan(adx).all()


class TestVWAP:
    def test_equals_typical_price_for_one_bar(self):
        result = ind.vwap([102.0], [98.0], [100.0], [5.0])
        assert result[0] == pytest.approx(100.0)

    def test_is_volume_weighted(self):
        """A huge-volume bar must dominate the average."""
        high = np.array([10.0, 20.0])
        low = np.array([10.0, 20.0])
        close = np.array([10.0, 20.0])
        volume = np.array([1.0, 999.0])
        result = ind.vwap(high, low, close, volume)
        assert result[-1] > 19.9

    def test_resets_each_session(self):
        day = 86_400_000
        # Two bars on day 0 at price 10, one bar on day 1 at price 100.
        times = np.array([0, day // 2, day])
        result = ind.vwap(
            np.array([10.0, 10.0, 100.0]), np.array([10.0, 10.0, 100.0]),
            np.array([10.0, 10.0, 100.0]), np.array([1.0, 1.0, 1.0]), times,
        )
        assert result[-1] == pytest.approx(100.0), "the new session must not carry over"


class TestVolumeAndHelpers:
    def test_volume_ratio_of_constant_volume_is_one(self):
        assert ind.volume_ratio(np.full(50, 10.0), 20)[-1] == pytest.approx(1.0)

    def test_volume_spike_is_detected(self):
        volume = np.full(50, 10.0)
        volume[-1] = 30.0
        assert ind.volume_ratio(volume, 20)[-1] > 2.0

    def test_rolling_slope_sign_follows_trend(self):
        up = ind.rolling_slope(np.arange(100.0, 200.0), 20)
        down = ind.rolling_slope(np.arange(200.0, 100.0, -1.0), 20)
        assert up[-1] > 0 and down[-1] < 0

    def test_zscore_of_constant_is_zero_or_nan(self):
        result = ind.zscore(np.full(50, 5.0), 20)
        assert np.isnan(result[-1]) or result[-1] == pytest.approx(0.0)

    def test_last_valid_raises_on_nan(self):
        with pytest.raises(InsufficientData):
            ind.last_valid(np.array([np.nan]))

    def test_safe_last_returns_default_on_nan(self):
        assert ind.safe_last(np.array([np.nan]), default=7.0) == 7.0

    def test_last_valid_offset(self):
        assert ind.last_valid(np.array([1.0, 2.0, 3.0]), offset=1) == 2.0


class TestStructure:
    def test_finds_an_obvious_swing_high(self):
        high = np.array([1, 2, 3, 4, 5, 9, 5, 4, 3, 2, 1], dtype=float)
        assert 5 in struct.find_swing_highs(high, lookback=3)

    def test_finds_an_obvious_swing_low(self):
        low = np.array([9, 8, 7, 6, 5, 1, 5, 6, 7, 8, 9], dtype=float)
        assert 5 in struct.find_swing_lows(low, lookback=3)

    def test_no_pivots_in_a_monotonic_series(self):
        values = np.arange(50.0)
        assert struct.find_swing_highs(values, 5).size == 0

    def test_ties_are_not_pivots(self):
        """A flat top is ambiguous; requiring a strict max avoids double-counting."""
        high = np.array([1, 2, 5, 5, 2, 1, 0, 1, 2], dtype=float)
        assert struct.find_swing_highs(high, lookback=2).size == 0

    def test_nearby_levels_cluster_together(self):
        high = np.array([1, 2, 10.0, 2, 1, 2, 10.1, 2, 1], dtype=float)
        low = np.full(9, 0.5)
        _, resistances = struct.support_resistance(high, low, lookback=2, tolerance=0.5)
        assert any(lv.touches >= 2 for lv in resistances)

    def test_nearest_level_respects_direction(self):
        levels = [
            struct.Level(90.0, "support", 2, 0),
            struct.Level(110.0, "resistance", 2, 0),
        ]
        assert struct.nearest_level(levels, 100.0, below=True).price == 90.0
        assert struct.nearest_level(levels, 100.0, below=False).price == 110.0

    def test_nearest_level_returns_none_when_empty(self):
        assert struct.nearest_level([], 100.0, below=True) is None

    def test_structure_bias_detects_uptrend(self):
        """A rising staircase of higher highs and higher lows must read as LONG.

        The oscillation amplitude has to exceed the trend's advance over half a
        cycle, otherwise the series is effectively monotonic and forms no
        pivots at all.
        """
        n = 200
        base = np.arange(n, dtype=float)
        wave = np.sin(np.linspace(0, 12 * np.pi, n)) * 12
        high = base + wave + 1
        low = base + wave - 1
        assert struct.structure_bias(high, low, lookback=3) is Side.LONG

    def test_structure_bias_detects_downtrend(self):
        n = 200
        base = np.arange(n, 0, -1, dtype=float)
        wave = np.sin(np.linspace(0, 12 * np.pi, n)) * 12
        assert struct.structure_bias(base + wave + 1, base + wave - 1, lookback=3) is Side.SHORT

    def test_structure_bias_is_none_when_mixed(self, rng):
        """Choppy, directionless data must return None, not a weak guess."""
        noise = 100 + rng.standard_normal(300) * 5
        assert struct.structure_bias(noise + 1, noise - 1, lookback=3) is None

    def test_distance_in_atr_handles_zero_atr(self):
        assert struct.distance_in_atr(100.0, 90.0, 0.0) == float("inf")

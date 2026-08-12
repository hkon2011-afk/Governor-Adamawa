"""Indicator correctness and causality tests.

Two classes of assertion:

* **Value checks** against hand-computed or analytically-known results.
* **Causality checks**: appending future bars must never change past values.
  This is the property that makes a backtest trustworthy.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from meanrev.config.schema import IndicatorConfig, TimeframeConfig
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.data.synthetic import mean_reverting_series, trending_series
from meanrev.indicators import core
from meanrev.indicators.features import build_feature_set, compute_features


@pytest.fixture(scope="module")
def candles() -> pd.DataFrame:
    return mean_reverting_series(n=1200, seed=3)


def test_sma_matches_manual_mean():
    s = pd.Series([1.0, 2.0, 3.0, 4.0, 5.0])
    out = core.sma(s, 3)
    assert np.isnan(out.iloc[0]) and np.isnan(out.iloc[1])
    assert out.iloc[2] == pytest.approx(2.0)
    assert out.iloc[4] == pytest.approx(4.0)


def test_ema_recursion_matches_definition():
    s = pd.Series(np.arange(1, 21, dtype="float64"))
    period = 5
    out = core.ema(s, period)
    alpha = 2.0 / (period + 1)
    # Recompute the recursion from the first non-NaN value onwards.
    manual = out.iloc[period - 1]
    for i in range(period, len(s)):
        manual = alpha * s.iloc[i] + (1 - alpha) * manual
        assert out.iloc[i] == pytest.approx(manual)


def test_bollinger_band_geometry(candles):
    bands = core.bollinger(candles["close"], 20, 2.0)
    valid = bands.dropna()
    assert (valid["bb_upper"] >= valid["bb_mid"]).all()
    assert (valid["bb_mid"] >= valid["bb_lower"]).all()
    # Band half-width equals num_std * population sigma.
    sd = core.rolling_std(candles["close"], 20).dropna()
    half = (valid["bb_upper"] - valid["bb_mid"])
    assert np.allclose(half.to_numpy(), (2.0 * sd.loc[half.index]).to_numpy())
    # %B is 1 at the upper band and 0 at the lower band.
    assert bands["bb_pctb"].dropna().between(-3, 4).all()


def test_bollinger_rejects_bad_std(candles):
    with pytest.raises(ValueError):
        core.bollinger(candles["close"], 20, 0.0)


def test_rsi_bounds_and_extremes():
    rising = pd.Series(np.linspace(100, 200, 60))
    out = core.rsi(rising, 14).dropna()
    assert (out <= 100.0).all() and (out >= 0.0).all()
    assert out.iloc[-1] == pytest.approx(100.0)

    falling = pd.Series(np.linspace(200, 100, 60))
    out_down = core.rsi(falling, 14).dropna()
    assert out_down.iloc[-1] < 1.0

    flat = pd.Series([100.0] * 60)
    assert core.rsi(flat, 14).dropna().iloc[-1] == pytest.approx(50.0)


def test_true_range_uses_previous_close():
    frame = pd.DataFrame(
        {"high": [10.0, 12.0], "low": [9.0, 11.5], "close": [9.5, 11.8]}
    )
    tr = core.true_range(frame["high"], frame["low"], frame["close"])
    assert tr.iloc[0] == pytest.approx(1.0)          # first bar: h - l
    assert tr.iloc[1] == pytest.approx(12.0 - 9.5)   # gap up: h - prev_close


def test_atr_is_positive_and_scaled(candles):
    out = core.atr(candles["high"], candles["low"], candles["close"], 14).dropna()
    assert (out > 0).all()
    assert out.max() < candles["close"].max()


def test_adx_low_in_range_high_in_trend():
    ranging = mean_reverting_series(n=1500, kappa=0.08, seed=5)
    trending = trending_series(n=1500, drift_per_bar=0.002, sigma=0.003, seed=5)
    adx_range = core.adx(ranging["high"], ranging["low"], ranging["close"], 14)["adx"]
    adx_trend = core.adx(trending["high"], trending["low"], trending["close"], 14)["adx"]
    assert adx_range.dropna().mean() < adx_trend.dropna().mean()


def test_zscore_is_standardised(candles):
    z = core.zscore(candles["close"], 50).dropna()
    assert abs(z.mean()) < 0.5
    assert 0.5 < z.std() < 2.0


def test_half_life_detects_mean_reversion():
    ranging = mean_reverting_series(n=800, kappa=0.05, seed=9)
    hl = core.half_life(ranging["close"], 200).dropna()
    assert len(hl) > 0
    # Theoretical half-life is ln(2)/kappa ~ 13.9 bars; allow a wide band since
    # the rolling OLS estimate is noisy.
    assert 2 < hl.median() < 80


def test_hurst_below_half_for_mean_reverting_series():
    ranging = mean_reverting_series(n=900, kappa=0.08, seed=17)
    h = core.hurst_exponent(ranging["close"], 200).dropna()
    assert len(h) > 0
    assert h.median() < 0.5


def test_rolling_percentile_range(candles):
    width = core.bollinger(candles["close"], 20, 2.0)["bb_width"]
    pct = core.rolling_percentile(width, 200).dropna()
    assert pct.between(0.0, 1.0).all()


@pytest.mark.parametrize(
    "fn",
    [
        lambda df: core.rsi(df["close"], 14),
        lambda df: core.atr(df["high"], df["low"], df["close"], 14),
        lambda df: core.adx(df["high"], df["low"], df["close"], 14)["adx"],
        lambda df: core.bollinger(df["close"], 20, 2.0)["bb_upper"],
        lambda df: core.zscore(df["close"], 20),
        lambda df: core.rolling_vwap(df["high"], df["low"], df["close"], df["volume"], 96),
        lambda df: core.ema(df["close"], 200),
        lambda df: core.rolling_percentile(df["close"], 100),
    ],
)
def test_indicators_are_causal(candles, fn):
    """Values computed on a prefix must equal values computed on the full set."""
    cut = 800
    prefix = fn(candles.iloc[:cut]).dropna()
    full = fn(candles).dropna()
    common = prefix.index.intersection(full.index)
    assert len(common) > 50
    np.testing.assert_allclose(
        prefix.loc[common].to_numpy(), full.loc[common].to_numpy(), rtol=1e-9, atol=1e-9
    )


def test_indicators_reject_short_periods(candles):
    for fn in (core.sma, core.ema, core.rsi, core.zscore):
        with pytest.raises(ValueError):
            fn(candles["close"], 1)


def test_feature_frame_has_required_columns(candles):
    features = compute_features(candles, IndicatorConfig())
    for col in ("bb_upper", "bb_lower", "rsi", "atr", "adx", "zscore", "ema_trend",
                "bb_width_pct", "swing_high", "swing_low", "vwap"):
        assert col in features.columns
    tail = features.dropna()
    assert len(tail) > 100


def test_multi_timeframe_alignment_is_causal():
    """A 4h feature must not be visible before that 4h bar has closed."""
    base = mean_reverting_series(n=2000, seed=21, timeframe="15m")
    tfs = TimeframeConfig(execution="15m", confirmation="1h", trend="4h")
    features = build_feature_set({"15m": base}, IndicatorConfig(), tfs)

    trend = compute_features(ohlcv_mod.resample(base, "4h"), IndicatorConfig())
    step = pd.Timedelta(hours=4)

    sample = features.dropna(subset=["t_close"]).index[-50:]
    for ts in sample:
        # The projected trend close must come from a 4h bar that already closed.
        source_open = trend.index[trend.index + step <= ts][-1]
        assert features.loc[ts, "t_close"] == pytest.approx(trend.loc[source_open, "close"])
        assert source_open + step <= ts


def test_resample_drops_incomplete_final_bar():
    base = mean_reverting_series(n=10, seed=1, timeframe="15m")  # 2.5 hours
    hourly = ohlcv_mod.resample(base, "1h")
    # 10 * 15m = 150 minutes -> two complete hours, the third is partial.
    assert len(hourly) == 2
    assert hourly["high"].iloc[0] == pytest.approx(base["high"].iloc[:4].max())
    assert hourly["volume"].iloc[0] == pytest.approx(base["volume"].iloc[:4].sum())

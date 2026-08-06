"""Shared pytest fixtures."""

from __future__ import annotations

from datetime import UTC, datetime

import numpy as np
import pytest

from btcbot.config import RiskSettings, Settings, StrategySettings
from btcbot.core.enums import Side, Timeframe
from btcbot.core.models import Candle, Position, SymbolFilters, TakeProfitLeg
from btcbot.logging_setup import setup_logging


@pytest.fixture(scope="session", autouse=True)
def _quiet_logging(tmp_path_factory):
    """Send test logs to a temp directory instead of the project tree."""
    setup_logging("CRITICAL", tmp_path_factory.mktemp("logs"), quiet_console=True)


@pytest.fixture
def settings() -> Settings:
    """Default settings with the .env file ignored, so tests are hermetic."""
    return Settings(_env_file=None)


@pytest.fixture
def strategy_cfg() -> StrategySettings:
    return StrategySettings(_env_file=None)


@pytest.fixture
def risk_cfg() -> RiskSettings:
    return RiskSettings(_env_file=None)


@pytest.fixture
def symbol_filters() -> SymbolFilters:
    return SymbolFilters(
        symbol="BTCUSDT", tick_size=0.01, step_size=0.00001,
        min_qty=0.00001, min_notional=10.0,
    )


def make_candle(
    open_time: int = 0,
    open_: float = 100.0,
    high: float = 101.0,
    low: float = 99.0,
    close: float = 100.5,
    volume: float = 10.0,
    interval_ms: int = 900_000,
    is_closed: bool = True,
) -> Candle:
    """Build a single candle with sane defaults."""
    return Candle(
        open_time=open_time, open=open_, high=high, low=low, close=close,
        volume=volume, close_time=open_time + interval_ms - 1,
        quote_volume=volume * close, trades=10, is_closed=is_closed,
    )


@pytest.fixture
def candle_factory():
    return make_candle


@pytest.fixture
def long_position() -> Position:
    """A long with a 100-point stop and a two-leg ladder at 1.5R and 3R."""
    position = Position(
        symbol="BTCUSDT", side=Side.LONG, entry_price=30_000.0, quantity=1.0,
        stop_loss=29_900.0, initial_stop_loss=29_900.0,
        opened_at=datetime(2024, 1, 1, tzinfo=UTC), entry_atr=55.0, initial_quantity=1.0,
    )
    position.take_profits = [
        TakeProfitLeg(price=30_150.0, fraction=0.5, r_multiple=1.5),
        TakeProfitLeg(price=30_300.0, fraction=0.5, r_multiple=3.0),
    ]
    return position


@pytest.fixture
def short_position() -> Position:
    position = Position(
        symbol="BTCUSDT", side=Side.SHORT, entry_price=30_000.0, quantity=1.0,
        stop_loss=30_100.0, initial_stop_loss=30_100.0,
        opened_at=datetime(2024, 1, 1, tzinfo=UTC), entry_atr=55.0, initial_quantity=1.0,
    )
    position.take_profits = [
        TakeProfitLeg(price=29_850.0, fraction=0.5, r_multiple=1.5),
        TakeProfitLeg(price=29_700.0, fraction=0.5, r_multiple=3.0),
    ]
    return position


@pytest.fixture
def trending_candles() -> list[Candle]:
    from btcbot.data.synthetic import generate_trending

    return generate_trending(1200, direction=1, timeframe=Timeframe.M15, seed=5)


@pytest.fixture
def flat_candles() -> list[Candle]:
    from btcbot.data.synthetic import generate_flat

    return generate_flat(1200, timeframe=Timeframe.M15, seed=9)


@pytest.fixture
def rng() -> np.random.Generator:
    return np.random.default_rng(1234)

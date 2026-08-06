"""Enumerations shared across the whole system.

Keeping these in one place means the database layer, the strategy layer and the
notification layer all agree on the exact spelling of every state value.
"""

from __future__ import annotations

from enum import StrEnum


class Side(StrEnum):
    """Direction of a position or order."""

    LONG = "LONG"
    SHORT = "SHORT"

    @property
    def sign(self) -> int:
        """+1 for long, -1 for short. Lets P&L maths stay direction-agnostic."""
        return 1 if self is Side.LONG else -1

    @property
    def opposite(self) -> Side:
        return Side.SHORT if self is Side.LONG else Side.LONG


class OrderSide(StrEnum):
    """Binance order side. Distinct from :class:`Side` because closing a LONG
    position requires a SELL order, so the two concepts must not be conflated."""

    BUY = "BUY"
    SELL = "SELL"


class OrderType(StrEnum):
    MARKET = "MARKET"
    LIMIT = "LIMIT"
    STOP_LOSS_LIMIT = "STOP_LOSS_LIMIT"
    TAKE_PROFIT_LIMIT = "TAKE_PROFIT_LIMIT"


class OrderStatus(StrEnum):
    NEW = "NEW"
    PARTIALLY_FILLED = "PARTIALLY_FILLED"
    FILLED = "FILLED"
    CANCELED = "CANCELED"
    REJECTED = "REJECTED"
    EXPIRED = "EXPIRED"


class TradeStatus(StrEnum):
    OPEN = "OPEN"
    CLOSED = "CLOSED"


class ExitReason(StrEnum):
    """Why a position was closed. Drives both analytics and Telegram alerts."""

    STOP_LOSS = "STOP_LOSS"
    TAKE_PROFIT = "TAKE_PROFIT"
    TRAILING_STOP = "TRAILING_STOP"
    TIME_STOP = "TIME_STOP"
    TREND_INVALIDATION = "TREND_INVALIDATION"
    MANUAL = "MANUAL"
    SHUTDOWN = "SHUTDOWN"

    @property
    def is_loss_by_design(self) -> bool:
        """True for exits that are expected to be losses (risk events)."""
        return self is ExitReason.STOP_LOSS


class TradingMode(StrEnum):
    LIVE = "live"
    PAPER = "paper"
    BACKTEST = "backtest"


class BotState(StrEnum):
    """Top-level state machine of the engine, surfaced on the dashboard."""

    STARTING = "STARTING"
    SCANNING = "SCANNING"
    IN_POSITION = "IN_POSITION"
    PAUSED_DAILY_LOSS = "PAUSED_DAILY_LOSS"
    PAUSED_LOSS_STREAK = "PAUSED_LOSS_STREAK"
    PAUSED_MANUAL = "PAUSED_MANUAL"
    HALTED_ERROR = "HALTED_ERROR"
    STOPPED = "STOPPED"

    @property
    def is_paused(self) -> bool:
        return self in {
            BotState.PAUSED_DAILY_LOSS,
            BotState.PAUSED_LOSS_STREAK,
            BotState.PAUSED_MANUAL,
        }


class Timeframe(StrEnum):
    """Binance kline intervals used by this system."""

    M5 = "5m"
    M15 = "15m"
    H1 = "1h"
    H4 = "4h"
    D1 = "1d"

    @property
    def milliseconds(self) -> int:
        return {
            Timeframe.M5: 5 * 60_000,
            Timeframe.M15: 15 * 60_000,
            Timeframe.H1: 60 * 60_000,
            Timeframe.H4: 4 * 60 * 60_000,
            Timeframe.D1: 24 * 60 * 60_000,
        }[self]

    @property
    def seconds(self) -> int:
        return self.milliseconds // 1000


class SignalKind(StrEnum):
    LONG = "LONG"
    SHORT = "SHORT"
    NONE = "NONE"

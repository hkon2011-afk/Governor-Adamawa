"""Exception hierarchy.

The split that matters operationally is :class:`TransientError` (retry with
backoff) versus :class:`FatalError` (stop and alert a human). The engine's
error handling branches on exactly that distinction.
"""

from __future__ import annotations


class BotError(Exception):
    """Base class for every error raised by this package."""


class TransientError(BotError):
    """Temporary failure -- network blip, 5xx, rate limit. Safe to retry."""


class FatalError(BotError):
    """Unrecoverable. The engine shuts down and notifies rather than guessing."""


# --- Exchange -----------------------------------------------------------


class ExchangeError(BotError):
    """Any error originating from the exchange API."""

    def __init__(self, message: str, code: int | None = None, status: int | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status

    def __str__(self) -> str:
        parts = [super().__str__()]
        if self.code is not None:
            parts.append(f"code={self.code}")
        if self.status is not None:
            parts.append(f"http={self.status}")
        return " ".join(parts)


class RateLimitError(TransientError, ExchangeError):
    """HTTP 429/418. Back off; repeated violations lead to an IP ban."""

    def __init__(self, message: str, retry_after: float = 60.0, **kw) -> None:
        ExchangeError.__init__(self, message, **kw)
        self.retry_after = retry_after


class ExchangeUnavailable(TransientError, ExchangeError):
    """HTTP 5xx or a connection failure."""


class AuthenticationError(FatalError, ExchangeError):
    """Bad API key/secret, or missing permissions. Retrying will not help."""


class InsufficientBalance(BotError):
    """Not enough free balance to place the intended order."""


class OrderRejected(BotError):
    """The exchange refused the order (filters, notional, precision)."""


# --- Internal -----------------------------------------------------------


class ConfigurationError(FatalError):
    """Invalid or missing configuration."""


class RiskLimitBreached(BotError):
    """A risk guard blocked an action. Not an error -- the system working."""

    def __init__(self, message: str, limit_name: str = "") -> None:
        super().__init__(message)
        self.limit_name = limit_name


class InsufficientData(BotError):
    """Not enough candles to compute the indicators being requested."""


class DataIntegrityError(BotError):
    """Candle series has gaps, duplicates or out-of-order timestamps."""

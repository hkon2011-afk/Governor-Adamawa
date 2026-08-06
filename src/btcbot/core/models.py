"""Immutable-ish domain objects passed between layers.

These are plain dataclasses rather than ORM rows on purpose: the strategy and
risk layers should be usable (and testable) with no database present at all.
The storage layer maps them onto SQLAlchemy models at the boundary.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import UTC, datetime

from btcbot.core.enums import ExitReason, Side, SignalKind, Timeframe, TradeStatus


def utcnow() -> datetime:
    """Timezone-aware UTC now. Never use naive datetimes anywhere in this codebase."""
    return datetime.now(UTC)


def ms_to_dt(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000, tz=UTC)


def dt_to_ms(dt: datetime) -> int:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return int(dt.timestamp() * 1000)


@dataclass(slots=True, frozen=True)
class Candle:
    """A single OHLCV bar.

    ``open_time``/``close_time`` are epoch milliseconds, matching the Binance
    kline payload exactly so no lossy conversion happens on ingest.
    """

    open_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_time: int
    quote_volume: float = 0.0
    trades: int = 0
    is_closed: bool = True

    @property
    def open_dt(self) -> datetime:
        return ms_to_dt(self.open_time)

    @property
    def close_dt(self) -> datetime:
        return ms_to_dt(self.close_time)

    @property
    def typical_price(self) -> float:
        return (self.high + self.low + self.close) / 3.0

    @property
    def range(self) -> float:
        return self.high - self.low

    @property
    def body(self) -> float:
        return abs(self.close - self.open)

    @property
    def is_bullish(self) -> bool:
        return self.close >= self.open

    @classmethod
    def from_rest(cls, row: list) -> Candle:
        """Build from a Binance REST ``/api/v3/klines`` row.

        Row layout (Binance docs): ``[openTime, open, high, low, close, volume,
        closeTime, quoteAssetVolume, numberOfTrades, ...]``.
        """
        return cls(
            open_time=int(row[0]),
            open=float(row[1]),
            high=float(row[2]),
            low=float(row[3]),
            close=float(row[4]),
            volume=float(row[5]),
            close_time=int(row[6]),
            quote_volume=float(row[7]),
            trades=int(row[8]),
            is_closed=True,
        )

    @classmethod
    def from_ws(cls, k: dict) -> Candle:
        """Build from the ``k`` object of a Binance kline websocket event."""
        return cls(
            open_time=int(k["t"]),
            open=float(k["o"]),
            high=float(k["h"]),
            low=float(k["l"]),
            close=float(k["c"]),
            volume=float(k["v"]),
            close_time=int(k["T"]),
            quote_volume=float(k.get("q", 0.0)),
            trades=int(k.get("n", 0)),
            is_closed=bool(k.get("x", False)),
        )


@dataclass(slots=True)
class ConditionResult:
    """One independent entry condition and whether it passed.

    The strategy requires N of these to be true simultaneously; keeping the
    per-condition detail makes every signal fully auditable in the trade journal.
    """

    name: str
    passed: bool
    detail: str = ""

    def __str__(self) -> str:
        mark = "PASS" if self.passed else "fail"
        return f"[{mark}] {self.name}: {self.detail}" if self.detail else f"[{mark}] {self.name}"


@dataclass(slots=True)
class Signal:
    """A fully-formed trade proposal emitted by the strategy.

    A signal carries its own stop and target prices because those are derived
    from the same ATR/structure snapshot that produced the entry decision;
    recomputing them later would risk using a different bar.
    """

    kind: SignalKind
    timestamp: datetime
    price: float
    atr: float
    stop_loss: float
    take_profits: list[float] = field(default_factory=list)
    conditions: list[ConditionResult] = field(default_factory=list)
    score: int = 0
    required_score: int = 0
    rejected_by: str | None = None
    meta: dict = field(default_factory=dict)

    @property
    def is_actionable(self) -> bool:
        return self.kind is not SignalKind.NONE and self.rejected_by is None

    @property
    def side(self) -> Side | None:
        if self.kind is SignalKind.LONG:
            return Side.LONG
        if self.kind is SignalKind.SHORT:
            return Side.SHORT
        return None

    @property
    def risk_per_unit(self) -> float:
        """Distance from entry to stop, in quote currency per unit of base asset."""
        return abs(self.price - self.stop_loss)

    @property
    def reward_risk(self) -> float:
        """R:R measured against the final take-profit target."""
        if not self.take_profits or self.risk_per_unit <= 0:
            return 0.0
        return abs(self.take_profits[-1] - self.price) / self.risk_per_unit

    @property
    def passed_conditions(self) -> list[str]:
        return [c.name for c in self.conditions if c.passed]

    @property
    def failed_conditions(self) -> list[str]:
        return [c.name for c in self.conditions if not c.passed]

    def explain(self) -> str:
        lines = [f"{self.kind} @ {self.price:.2f} (score {self.score}/{self.required_score})"]
        lines.extend(f"  {c}" for c in self.conditions)
        if self.rejected_by:
            lines.append(f"  REJECTED BY: {self.rejected_by}")
        return "\n".join(lines)


@dataclass(slots=True)
class TakeProfitLeg:
    """One rung of the scaled take-profit ladder."""

    price: float
    fraction: float  # portion of the ORIGINAL position size to close here
    r_multiple: float
    filled: bool = False
    filled_at: datetime | None = None
    filled_price: float | None = None


@dataclass(slots=True)
class Position:
    """A live position with its protective orders.

    Invariant enforced elsewhere in the system: ``stop_loss`` is never ``None``
    and never widened beyond its initial value.
    """

    symbol: str
    side: Side
    entry_price: float
    quantity: float
    stop_loss: float
    initial_stop_loss: float
    take_profits: list[TakeProfitLeg] = field(default_factory=list)
    opened_at: datetime = field(default_factory=utcnow)
    entry_atr: float = 0.0
    initial_quantity: float = 0.0
    realized_pnl: float = 0.0
    fees_paid: float = 0.0
    max_favorable_price: float = 0.0
    max_adverse_price: float = 0.0
    trailing_active: bool = False
    breakeven_moved: bool = False
    bars_held: int = 0
    trade_id: int | None = None
    client_order_id: str = ""
    stop_order_id: str | None = None
    signal_conditions: list[str] = field(default_factory=list)
    meta: dict = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.initial_quantity <= 0:
            self.initial_quantity = self.quantity
        if self.max_favorable_price <= 0:
            self.max_favorable_price = self.entry_price
        if self.max_adverse_price <= 0:
            self.max_adverse_price = self.entry_price

    @property
    def risk_per_unit(self) -> float:
        """Initial per-unit risk. Used as the denominator for every R-multiple."""
        return abs(self.entry_price - self.initial_stop_loss)

    @property
    def notional(self) -> float:
        return self.quantity * self.entry_price

    def unrealized_pnl(self, mark_price: float) -> float:
        """Open P&L in quote currency at ``mark_price`` (excludes exit fees)."""
        return (mark_price - self.entry_price) * self.quantity * self.side.sign

    def total_pnl(self, mark_price: float) -> float:
        """Realized (from partial exits) plus unrealized, net of fees paid so far."""
        return self.realized_pnl + self.unrealized_pnl(mark_price) - self.fees_paid

    def r_multiple(self, mark_price: float) -> float:
        """How many multiples of initial risk the position is currently up/down."""
        risk = self.risk_per_unit
        if risk <= 0:
            return 0.0
        return (mark_price - self.entry_price) * self.side.sign / risk

    def is_stop_hit(self, low: float, high: float) -> bool:
        """Whether a bar's range touched the stop. Uses the bar extreme that
        would have triggered first for this direction."""
        return low <= self.stop_loss if self.side is Side.LONG else high >= self.stop_loss

    def update_excursions(self, low: float, high: float) -> None:
        """Track MFE/MAE, which the trailing-stop logic and analytics both need."""
        if self.side is Side.LONG:
            self.max_favorable_price = max(self.max_favorable_price, high)
            self.max_adverse_price = min(self.max_adverse_price, low)
        else:
            self.max_favorable_price = min(self.max_favorable_price, low)
            self.max_adverse_price = max(self.max_adverse_price, high)

    @property
    def mfe_r(self) -> float:
        risk = self.risk_per_unit
        if risk <= 0:
            return 0.0
        return (self.max_favorable_price - self.entry_price) * self.side.sign / risk

    @property
    def mae_r(self) -> float:
        risk = self.risk_per_unit
        if risk <= 0:
            return 0.0
        return (self.max_adverse_price - self.entry_price) * self.side.sign / risk


@dataclass(slots=True)
class Trade:
    """A completed (or in-flight) trade record for the journal and analytics."""

    symbol: str
    side: Side
    entry_time: datetime
    entry_price: float
    quantity: float
    stop_loss: float
    take_profit: float
    status: TradeStatus = TradeStatus.OPEN
    exit_time: datetime | None = None
    exit_price: float | None = None
    exit_reason: ExitReason | None = None
    pnl: float = 0.0
    pnl_pct: float = 0.0
    r_multiple: float = 0.0
    fees: float = 0.0
    mfe_r: float = 0.0
    mae_r: float = 0.0
    bars_held: int = 0
    entry_atr: float = 0.0
    conditions: list[str] = field(default_factory=list)
    entry_timeframe: Timeframe = Timeframe.M15
    mode: str = "paper"
    notes: str = ""
    id: int | None = None

    @property
    def is_win(self) -> bool:
        return self.pnl > 0

    @property
    def duration_hours(self) -> float:
        if self.exit_time is None:
            return 0.0
        return (self.exit_time - self.entry_time).total_seconds() / 3600.0


@dataclass(slots=True)
class AccountState:
    """Balance snapshot plus the running risk counters that gate new entries."""

    equity: float
    starting_equity: float
    day_start_equity: float
    week_start_equity: float
    peak_equity: float
    consecutive_losses: int = 0
    trades_today: int = 0
    realized_pnl_today: float = 0.0
    realized_pnl_week: float = 0.0
    current_day: str = ""

    @property
    def daily_pnl_pct(self) -> float:
        if self.day_start_equity <= 0:
            return 0.0
        return (self.equity - self.day_start_equity) / self.day_start_equity

    @property
    def weekly_pnl_pct(self) -> float:
        if self.week_start_equity <= 0:
            return 0.0
        return (self.equity - self.week_start_equity) / self.week_start_equity

    @property
    def drawdown_pct(self) -> float:
        """Current drawdown from the equity peak, as a positive fraction."""
        if self.peak_equity <= 0:
            return 0.0
        return max(0.0, (self.peak_equity - self.equity) / self.peak_equity)

    @property
    def total_return_pct(self) -> float:
        if self.starting_equity <= 0:
            return 0.0
        return (self.equity - self.starting_equity) / self.starting_equity


@dataclass(slots=True)
class SymbolFilters:
    """Binance exchange trading rules for a symbol.

    Orders that violate these are rejected by the exchange, so quantities and
    prices are snapped to them before every submission.
    """

    symbol: str = "BTCUSDT"
    tick_size: float = 0.01
    step_size: float = 0.00001
    min_qty: float = 0.00001
    min_notional: float = 10.0
    base_asset: str = "BTC"
    quote_asset: str = "USDT"

    @staticmethod
    def _decimals(step: float) -> int:
        """Number of decimal places implied by a tick/step size."""
        if step <= 0:
            return 8
        d = round(-math.log10(step))
        return max(0, min(12, int(d)))

    def round_price(self, price: float) -> float:
        """Snap a price DOWN to the tick grid (floor avoids over-precision rejects)."""
        if self.tick_size <= 0:
            return price
        return round(math.floor(price / self.tick_size) * self.tick_size,
                     self._decimals(self.tick_size))

    def round_qty(self, qty: float) -> float:
        """Snap a quantity DOWN to the lot grid. Always floor: rounding up could
        exceed the intended risk budget or the available balance."""
        if self.step_size <= 0:
            return qty
        return round(math.floor(qty / self.step_size) * self.step_size,
                     self._decimals(self.step_size))

    def is_valid_order(self, qty: float, price: float) -> bool:
        return qty >= self.min_qty and qty * price >= self.min_notional

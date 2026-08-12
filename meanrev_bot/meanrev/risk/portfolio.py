"""Portfolio and position bookkeeping shared by the backtest and the live loop.

The same objects are used in every mode so that P&L, exposure and risk are
computed by exactly one implementation. Divergence between "backtest maths" and
"live maths" is a classic source of strategies that work on paper only.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

import pandas as pd

from meanrev.config.schema import Side


@dataclass
class Fill:
    """A single execution against an order."""

    timestamp: pd.Timestamp
    price: float
    quantity: float
    fee: float
    slippage_bps: float = 0.0
    liquidity: str = "taker"  # taker | maker
    order_id: str | None = None


@dataclass
class Position:
    """An open position, possibly built from several legs.

    Legs share a single stop by default (``GridConfig.shared_stop``); the risk
    accounting always uses the aggregate quantity so that scale-ins cannot
    quietly multiply the intended risk.
    """

    symbol: str
    side: Side
    quantity: float
    entry_price: float
    stop_price: float
    target_price: float
    opened_at: pd.Timestamp
    bars_held: int = 0
    legs: int = 1
    fees_paid: float = 0.0
    slippage_cost: float = 0.0
    initial_stop_price: float = 0.0
    initial_risk: float = 0.0
    max_favourable: float = 0.0
    max_adverse: float = 0.0
    entry_reason: str = ""
    regime_at_entry: str = ""
    features_at_entry: dict[str, float] = field(default_factory=dict)
    fills: list[Fill] = field(default_factory=list)
    stop_order_id: str | None = None
    target_order_id: str | None = None
    client_id: str = ""

    def __post_init__(self) -> None:
        if self.initial_stop_price == 0.0:
            self.initial_stop_price = self.stop_price
        if self.initial_risk == 0.0:
            self.initial_risk = abs(self.entry_price - self.stop_price) * self.quantity

    # -- valuation ---------------------------------------------------------
    def notional(self, price: float | None = None) -> float:
        return abs(self.quantity) * float(price if price is not None else self.entry_price)

    def unrealised_pnl(self, price: float) -> float:
        return (price - self.entry_price) * self.quantity * self.side.sign

    def unrealised_r(self, price: float) -> float:
        risk = abs(self.entry_price - self.initial_stop_price) * abs(self.quantity)
        return self.unrealised_pnl(price) / risk if risk > 0 else 0.0

    def open_risk(self, price: float) -> float:
        """Currency at risk if the stop is hit from here (never negative)."""
        loss_at_stop = (self.stop_price - price) * self.quantity * self.side.sign
        return max(-loss_at_stop, 0.0)

    def update_excursions(self, high: float, low: float) -> None:
        favourable = high if self.side is Side.LONG else low
        adverse = low if self.side is Side.LONG else high
        self.max_favourable = max(self.max_favourable, self.unrealised_pnl(favourable))
        self.max_adverse = min(self.max_adverse, self.unrealised_pnl(adverse))

    def add_leg(self, quantity: float, price: float, fee: float, timestamp: pd.Timestamp,
                stop_price: float | None = None) -> None:
        """Average in an additional leg, keeping aggregate risk accounting honest."""
        total_qty = self.quantity + quantity
        if total_qty <= 0:
            raise ValueError("scale-in must increase position size")
        self.entry_price = (self.entry_price * self.quantity + price * quantity) / total_qty
        self.quantity = total_qty
        self.legs += 1
        self.fees_paid += fee
        if stop_price is not None:
            self.stop_price = stop_price
        self.fills.append(Fill(timestamp, price, quantity, fee))
        self.initial_risk = abs(self.entry_price - self.initial_stop_price) * self.quantity


@dataclass
class ClosedTrade:
    """A completed round trip - the atomic record for all performance analysis."""

    symbol: str
    side: Side
    quantity: float
    entry_time: pd.Timestamp
    exit_time: pd.Timestamp
    entry_price: float
    exit_price: float
    stop_price: float
    target_price: float
    gross_pnl: float
    fees: float
    slippage_cost: float
    net_pnl: float
    r_multiple: float
    bars_held: int
    exit_reason: str
    entry_reason: str = ""
    regime_at_entry: str = ""
    equity_before: float = 0.0
    equity_after: float = 0.0
    max_favourable: float = 0.0
    max_adverse: float = 0.0
    legs: int = 1
    features_at_entry: dict[str, float] = field(default_factory=dict)

    @property
    def is_win(self) -> bool:
        return self.net_pnl > 0

    @property
    def holding_hours(self) -> float:
        return (self.exit_time - self.entry_time).total_seconds() / 3600.0

    @property
    def return_pct(self) -> float:
        base = self.equity_before or (self.entry_price * self.quantity)
        return 100.0 * self.net_pnl / base if base else 0.0

    def to_row(self) -> dict:
        row = {
            "symbol": self.symbol,
            "side": self.side.value,
            "quantity": self.quantity,
            "entry_time": self.entry_time,
            "exit_time": self.exit_time,
            "entry_price": self.entry_price,
            "exit_price": self.exit_price,
            "stop_price": self.stop_price,
            "target_price": self.target_price,
            "gross_pnl": self.gross_pnl,
            "fees": self.fees,
            "slippage_cost": self.slippage_cost,
            "net_pnl": self.net_pnl,
            "r_multiple": self.r_multiple,
            "bars_held": self.bars_held,
            "holding_hours": self.holding_hours,
            "exit_reason": self.exit_reason,
            "entry_reason": self.entry_reason,
            "regime_at_entry": self.regime_at_entry,
            "equity_before": self.equity_before,
            "equity_after": self.equity_after,
            "max_favourable": self.max_favourable,
            "max_adverse": self.max_adverse,
            "legs": self.legs,
        }
        row.update({f"f_{k}": v for k, v in self.features_at_entry.items()})
        return row


@dataclass
class Portfolio:
    """Cash, open positions and realised results.

    Accounting model (identical for longs and shorts, spot or perpetual):

    * opening a position charges only the **entry fee** to cash; the notional
      is tracked as exposure rather than deducted, which keeps the maths the
      same whether the venue is spot or margin;
    * ``equity = cash + sum(unrealised P&L)``;
    * closing credits ``gross P&L - exit fee`` to cash.

    Exposure limits - not cash - are what bound position size, so leverage can
    never creep in unnoticed.
    """

    initial_equity: float
    cash: float = 0.0
    positions: dict[str, Position] = field(default_factory=dict)
    closed_trades: list[ClosedTrade] = field(default_factory=list)
    realised_pnl: float = 0.0
    fees_paid: float = 0.0

    def __post_init__(self) -> None:
        if self.cash == 0.0:
            self.cash = self.initial_equity

    # -- state -------------------------------------------------------------
    def equity(self, prices: dict[str, float]) -> float:
        unrealised = sum(
            pos.unrealised_pnl(prices.get(symbol, pos.entry_price))
            for symbol, pos in self.positions.items()
        )
        return self.cash + unrealised

    def gross_exposure(self, prices: dict[str, float]) -> float:
        return sum(
            pos.notional(prices.get(symbol, pos.entry_price))
            for symbol, pos in self.positions.items()
        )

    def open_risk(self, prices: dict[str, float]) -> float:
        return sum(
            pos.open_risk(prices.get(symbol, pos.entry_price))
            for symbol, pos in self.positions.items()
        )

    def symbol_notional(self, symbol: str, price: float | None = None) -> float:
        pos = self.positions.get(symbol)
        return pos.notional(price) if pos else 0.0

    def has_position(self, symbol: str) -> bool:
        return symbol in self.positions

    @property
    def open_count(self) -> int:
        return len(self.positions)

    # -- mutation ----------------------------------------------------------
    def open_position(self, position: Position) -> None:
        """Register a new position, charging its entry fee to cash.

        The fee is read from ``position.fees_paid`` so there is exactly one
        source of truth; passing it separately previously allowed the position's
        fee record and the cash movement to disagree, which understated costs in
        every closed-trade P&L.
        """
        if position.symbol in self.positions:
            raise ValueError(f"position already open for {position.symbol}")
        self.positions[position.symbol] = position
        self.cash -= position.fees_paid
        self.fees_paid += position.fees_paid

    def close_position(
        self,
        symbol: str,
        *,
        exit_price: float,
        exit_time: pd.Timestamp,
        fee: float,
        slippage_cost: float,
        reason: str,
        equity_before: float,
    ) -> ClosedTrade:
        position = self.positions.pop(symbol)
        gross = position.unrealised_pnl(exit_price)
        total_fees = position.fees_paid + fee
        net = gross - fee  # entry fees were already charged to cash
        self.cash += net
        self.realised_pnl += gross - total_fees
        self.fees_paid += fee

        risk = abs(position.entry_price - position.initial_stop_price) * abs(position.quantity)
        r_multiple = (gross - total_fees) / risk if risk > 0 else 0.0

        trade = ClosedTrade(
            symbol=symbol,
            side=position.side,
            quantity=position.quantity,
            entry_time=position.opened_at,
            exit_time=exit_time,
            entry_price=position.entry_price,
            exit_price=exit_price,
            stop_price=position.stop_price,
            target_price=position.target_price,
            gross_pnl=gross,
            fees=total_fees,
            slippage_cost=position.slippage_cost + slippage_cost,
            net_pnl=gross - total_fees,
            r_multiple=r_multiple,
            bars_held=position.bars_held,
            exit_reason=reason,
            entry_reason=position.entry_reason,
            regime_at_entry=position.regime_at_entry,
            equity_before=equity_before,
            equity_after=equity_before + (gross - total_fees),
            max_favourable=position.max_favourable,
            max_adverse=position.max_adverse,
            legs=position.legs,
            features_at_entry=position.features_at_entry,
        )
        self.closed_trades.append(trade)
        return trade

    def trades_frame(self) -> pd.DataFrame:
        if not self.closed_trades:
            return pd.DataFrame()
        return pd.DataFrame([t.to_row() for t in self.closed_trades])


def total_realised(trades: Iterable[ClosedTrade]) -> float:
    return sum(t.net_pnl for t in trades)

"""Transaction-cost model.

Applied identically in backtest and paper trading so that a paper run is a
genuine dress rehearsal. Three components:

* **Fee** - taker or maker, in basis points of notional.
* **Spread** - crossing costs half the quoted spread on each side.
* **Slippage** - a fixed component plus a spread-proportional component, with a
  larger figure for stop orders (which fill into a moving market by definition).

Every cost pushes the fill *against* the trader; there is no code path where
modelled slippage improves a fill. Optimistic cost modelling is the single most
common reason a profitable backtest becomes an unprofitable live account.
"""

from __future__ import annotations

from dataclasses import dataclass

from meanrev.config.schema import CostConfig, Side

BPS = 1e-4


@dataclass(frozen=True)
class ExecutionCost:
    """Cost breakdown for one side of a trade."""

    reference_price: float
    fill_price: float
    fee: float
    slippage_cost: float
    slippage_bps: float
    liquidity: str

    @property
    def total(self) -> float:
        return self.fee + self.slippage_cost


def slippage_bps(cfg: CostConfig, *, is_stop: bool = False, urgency: float = 1.0) -> float:
    """Expected adverse price movement, in basis points."""
    base = cfg.stop_slippage_bps if is_stop else cfg.slippage_bps
    return float((base + cfg.slippage_spread_mult * cfg.spread_bps) * max(urgency, 0.0))


def apply_slippage(price: float, side: Side, bps: float, *, entering: bool) -> float:
    """Move ``price`` against the trader by ``bps``.

    Entering long or exiting short means buying (pay up); entering short or
    exiting long means selling (receive less).
    """
    buying = (side is Side.LONG) == entering
    direction = 1.0 if buying else -1.0
    return float(price * (1.0 + direction * bps * BPS))


def fee_for(notional: float, cfg: CostConfig, *, liquidity: str = "taker") -> float:
    rate = cfg.taker_fee_bps if liquidity == "taker" else cfg.maker_fee_bps
    return float(abs(notional) * rate * BPS)


def execute_directional(
    *,
    reference_price: float,
    quantity: float,
    is_buy: bool,
    cfg: CostConfig,
    entering: bool = True,
    is_stop: bool = False,
    liquidity: str | None = None,
    urgency: float = 1.0,
) -> ExecutionCost:
    """Model a fill given the raw order direction (buy or sell).

    This is the primitive; :func:`execute` is the position-oriented wrapper.
    Keeping both is deliberate - an exchange adapter thinks in buy/sell orders
    while the strategy thinks in long/short positions, and conflating the two
    silently reverses the sign of modelled slippage on protective stops.
    """
    if liquidity is None:
        order_type = cfg.entry_order_type if entering else cfg.exit_order_type
        liquidity = "taker" if is_stop or order_type == "market" else "maker"

    bps = slippage_bps(cfg, is_stop=is_stop, urgency=urgency)
    # Half the spread is paid whenever we cross the book.
    if liquidity == "taker":
        bps += cfg.spread_bps / 2.0

    direction = 1.0 if is_buy else -1.0
    fill = float(reference_price * (1.0 + direction * bps * BPS))
    notional = abs(quantity) * fill
    fee = fee_for(notional, cfg, liquidity=liquidity)
    slip_cost = abs(fill - reference_price) * abs(quantity)
    return ExecutionCost(
        reference_price=float(reference_price),
        fill_price=float(fill),
        fee=float(fee),
        slippage_cost=float(slip_cost),
        slippage_bps=float(bps),
        liquidity=liquidity,
    )


def execute(
    *,
    reference_price: float,
    quantity: float,
    side: Side,
    entering: bool,
    cfg: CostConfig,
    is_stop: bool = False,
    liquidity: str | None = None,
    urgency: float = 1.0,
) -> ExecutionCost:
    """Model a fill for a *position* side.

    Opening a long or closing a short buys; opening a short or closing a long
    sells.
    """
    return execute_directional(
        reference_price=reference_price,
        quantity=quantity,
        is_buy=(side is Side.LONG) == entering,
        cfg=cfg,
        entering=entering,
        is_stop=is_stop,
        liquidity=liquidity,
        urgency=urgency,
    )


def round_trip_cost(notional: float, cfg: CostConfig) -> float:
    """Conservative estimate of the full cost of entering and exiting."""
    return float(abs(notional) * cfg.round_trip_cost_bps * BPS)


def breakeven_move_bps(cfg: CostConfig) -> float:
    """How far price must move just to cover costs."""
    return float(cfg.round_trip_cost_bps)

"""Stop-loss and take-profit engine.

Everything that happens to a position *after* entry lives here: the scaled
take-profit ladder, the move to break-even, the ATR trailing stop and the time
stop. The same code runs in backtest, paper and live modes, which is the only
way the three can be expected to agree.

Two conventions worth stating explicitly, because they decide whether a
backtest is honest:

**Adverse-first intrabar assumption.** An OHLC bar does not record whether the
high or the low came first. When a bar's range contains both the stop and a
take-profit, this engine always resolves the stop. That is the pessimistic
reading, and it is the right default: the alternative flatters every result and
the difference compounds across thousands of trades.

**Gaps fill at the open, in whichever direction hurts.** If price gapped
through the stop, the fill is the open, not the stop price. If it gapped
through a take-profit, the fill is also the open -- which happens to be better.
Both are what a real resting order would have done.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from btcbot.config import RiskSettings
from btcbot.core.enums import ExitReason, Side
from btcbot.core.models import Candle, Position, Signal, TakeProfitLeg, utcnow
from btcbot.logging_setup import get_logger

log = get_logger("risk.stops")

# Break-even stops are placed slightly *beyond* entry, by this fraction of the
# initial risk, so that a break-even exit still covers round-trip fees rather
# than turning into a small guaranteed loss.
BREAKEVEN_BUFFER_R = 0.05


@dataclass(slots=True)
class ExitEvent:
    """A fill that reduces or closes a position."""

    reason: ExitReason
    price: float
    quantity: float
    is_partial: bool = False
    leg_index: int | None = None


@dataclass(slots=True)
class BarOutcome:
    """Everything the stop engine decided for one bar."""

    exits: list[ExitEvent] = field(default_factory=list)
    stop_moved_to: float | None = None
    stop_move_reason: str = ""
    closed: bool = False

    @property
    def has_activity(self) -> bool:
        return bool(self.exits) or self.stop_moved_to is not None


def build_take_profit_legs(
    signal: Signal, quantity: float, cfg: RiskSettings
) -> list[TakeProfitLeg]:
    """Turn the configured R-multiple ladder into concrete price legs.

    The *last* leg absorbs any rounding residue in the fractions so the ladder
    always sums to exactly the position size -- otherwise a dust remainder would
    be left open forever.
    """
    if not signal.take_profits or signal.risk_per_unit <= 0:
        return []

    legs: list[TakeProfitLeg] = []
    remaining = quantity
    n = len(signal.take_profits)
    for i, price in enumerate(signal.take_profits):
        fraction = cfg.take_profit_fractions[i] if i < len(cfg.take_profit_fractions) else 0.0
        r_mult = (
            cfg.take_profit_r_multiples[i]
            if i < len(cfg.take_profit_r_multiples)
            else abs(price - signal.price) / signal.risk_per_unit
        )
        if i == n - 1:
            fraction = remaining / quantity if quantity > 0 else 0.0
        remaining -= quantity * fraction
        legs.append(TakeProfitLeg(price=price, fraction=fraction, r_multiple=r_mult))
    return legs


class StopEngine:
    """Manages protective and profit-taking exits for an open position."""

    def __init__(self, cfg: RiskSettings) -> None:
        self.cfg = cfg

    # --- stop movement -----------------------------------------------------

    def tighten_stop(self, position: Position, new_stop: float, reason: str) -> bool:
        """Move the stop, but *only* in the protective direction.

        This is the code-level enforcement of "never remove or widen a stop".
        Every stop change in the system routes through this method, so a widening
        attempt is impossible to express, not merely discouraged.
        """
        if position.side is Side.LONG:
            improves = new_stop > position.stop_loss
        else:
            improves = new_stop < position.stop_loss

        if not improves:
            return False

        old = position.stop_loss
        position.stop_loss = new_stop
        log.info(
            "stop tightened %.2f -> %.2f (%s) for %s position",
            old, new_stop, reason, position.side.value,
        )
        return True

    def _breakeven_price(self, position: Position) -> float:
        buffer = BREAKEVEN_BUFFER_R * position.risk_per_unit
        return position.entry_price + position.side.sign * buffer

    def _trailing_price(self, position: Position, atr_value: float) -> float:
        """ATR trail anchored to the best price seen so far, not the last close.

        Anchoring to the extreme means a sharp reversal gives back a bounded
        amount of open profit instead of an unbounded amount.
        """
        distance = self.cfg.trailing_atr_multiplier * atr_value
        return position.max_favorable_price - position.side.sign * distance

    def update_stop(self, position: Position, atr_value: float) -> tuple[float | None, str]:
        """Apply break-even and trailing logic. Returns ``(new_stop, reason)``."""
        r_now = position.mfe_r
        moved: float | None = None
        reason = ""

        # Stage 1: lift to break-even once the trade has proven itself.
        if not position.breakeven_moved and r_now >= self.cfg.breakeven_trigger_r:
            be = self._breakeven_price(position)
            if self.tighten_stop(position, be, "break-even"):
                position.breakeven_moved = True
                moved, reason = position.stop_loss, "breakeven"

        # Stage 2: trail once further in profit. Runs in the same bar as stage 1
        # when a large move triggers both -- the trail simply wins if it is tighter.
        if r_now >= self.cfg.trailing_trigger_r and atr_value > 0:
            trail = self._trailing_price(position, atr_value)
            if self.tighten_stop(position, trail, "ATR trail"):
                position.trailing_active = True
                moved, reason = position.stop_loss, "trailing"

        return moved, reason

    # --- exits --------------------------------------------------------------

    def _stop_fill_price(self, position: Position, candle: Candle) -> float:
        """Realistic stop fill, accounting for gaps through the level."""
        if position.side is Side.LONG:
            return min(position.stop_loss, candle.open) if candle.open < position.stop_loss \
                else position.stop_loss
        return max(position.stop_loss, candle.open) if candle.open > position.stop_loss \
            else position.stop_loss

    def _tp_fill_price(self, leg: TakeProfitLeg, position: Position, candle: Candle) -> float:
        """Take-profit fill, accounting for favourable gaps through the level."""
        if position.side is Side.LONG:
            return max(leg.price, candle.open) if candle.open > leg.price else leg.price
        return min(leg.price, candle.open) if candle.open < leg.price else leg.price

    def _touched(self, position: Position, leg: TakeProfitLeg, candle: Candle) -> bool:
        return candle.high >= leg.price if position.side is Side.LONG else candle.low <= leg.price

    def process_bar(
        self, position: Position, candle: Candle, atr_value: float
    ) -> BarOutcome:
        """Evaluate one bar against an open position.

        Sequence (deliberately pessimistic, see the module docstring):
        stop -> take-profit legs -> stop tightening -> time stop.
        """
        outcome = BarOutcome()
        position.bars_held += 1
        position.update_excursions(candle.low, candle.high)

        # 1. Protective stop first.
        if position.is_stop_hit(candle.low, candle.high):
            reason = ExitReason.TRAILING_STOP if position.trailing_active else ExitReason.STOP_LOSS
            if position.breakeven_moved and not position.trailing_active:
                # A break-even stop is not a "loss" in any meaningful sense;
                # label it as a trailing exit so the journal reads correctly.
                reason = ExitReason.TRAILING_STOP
            outcome.exits.append(
                ExitEvent(reason, self._stop_fill_price(position, candle), position.quantity)
            )
            outcome.closed = True
            return outcome

        # 2. Take-profit ladder, in ascending order.
        for i, leg in enumerate(position.take_profits):
            if leg.filled or not self._touched(position, leg, candle):
                continue
            fill_price = self._tp_fill_price(leg, position, candle)
            qty = min(position.initial_quantity * leg.fraction, position.quantity)
            # Dust guard: if what remains after this leg is negligible, close it all.
            if position.quantity - qty < position.initial_quantity * 0.01:
                qty = position.quantity

            leg.filled = True
            leg.filled_at = utcnow()
            leg.filled_price = fill_price
            is_partial = qty < position.quantity
            outcome.exits.append(
                ExitEvent(ExitReason.TAKE_PROFIT, fill_price, qty, is_partial, leg_index=i)
            )
            if not is_partial:
                outcome.closed = True
                return outcome

        # 3. Tighten the stop for whatever remains open.
        moved, reason = self.update_stop(position, atr_value)
        if moved is not None:
            outcome.stop_moved_to = moved
            outcome.stop_move_reason = reason

        # 4. Time stop: a setup that has not worked in N bars is no longer the
        #    setup that was entered.
        if position.bars_held >= self.cfg.max_bars_in_trade:
            outcome.exits.append(
                ExitEvent(ExitReason.TIME_STOP, candle.close, position.quantity)
            )
            outcome.closed = True

        return outcome

    def force_exit(self, position: Position, price: float, reason: ExitReason) -> ExitEvent:
        """Close the remainder of a position (trend flip, shutdown, operator)."""
        return ExitEvent(reason, price, position.quantity)


def apply_exit(position: Position, exit_event: ExitEvent, fee_rate: float = 0.0) -> float:
    """Apply a fill to a position and return the realised P&L for that fill.

    Mutates ``position`` (quantity, realised P&L, fees). Kept as a free function
    so the backtester, the paper broker and the live engine share one
    implementation of the accounting -- three copies of this would eventually
    disagree, and P&L that disagrees between modes is worse than no P&L at all.
    """
    qty = min(exit_event.quantity, position.quantity)
    if qty <= 0:
        return 0.0

    gross = (exit_event.price - position.entry_price) * qty * position.side.sign
    fee = exit_event.price * qty * fee_rate

    position.quantity -= qty
    position.realized_pnl += gross
    position.fees_paid += fee
    return gross - fee

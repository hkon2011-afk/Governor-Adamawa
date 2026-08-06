"""Invariant guards -- the rules the system must never violate.

These exist as explicit, testable assertions rather than as comments or
convention. Each one corresponds to a way real accounts get destroyed:

* averaging down turns a small loss into an account-ending one;
* removing a stop converts a bounded loss into an unbounded one;
* re-sizing after a loss ("I'll make it back on the next one") is how a 1%
  risk model quietly becomes a 10% one.

:class:`GuardViolation` is raised rather than logged, because a code path that
tries to do any of these is a bug that must not be allowed to reach an exchange.
"""

from __future__ import annotations

from btcbot.core.enums import Side
from btcbot.core.models import Position
from btcbot.logging_setup import get_logger

log = get_logger("risk.guards")


class GuardViolation(RuntimeError):
    """A hard trading invariant was violated. Never catch this to continue."""


def assert_no_average_down(position: Position, add_price: float) -> None:
    """Forbid adding to a position that is currently under water.

    Scaling *into* profit is legitimate; scaling into a loss is the single most
    reliable way to blow up an account, so it is blocked outright.
    """
    underwater = (
        add_price < position.entry_price
        if position.side is Side.LONG
        else add_price > position.entry_price
    )
    if underwater:
        raise GuardViolation(
            f"refusing to average down: {position.side.value} entry "
            f"{position.entry_price:.2f}, attempted add at {add_price:.2f}"
        )


def assert_stop_present(position: Position) -> None:
    """Every open position must carry a live, sane stop."""
    if position.stop_loss is None or position.stop_loss <= 0:
        raise GuardViolation("position has no stop loss")
    before_breakeven = not position.breakeven_moved and not position.trailing_active
    if (
        position.side is Side.LONG
        and position.stop_loss >= position.entry_price
        and before_breakeven
    ):
        raise GuardViolation(
            f"long stop {position.stop_loss:.2f} is at or above entry "
            f"{position.entry_price:.2f} before break-even"
        )
    if (
        position.side is Side.SHORT
        and position.stop_loss <= position.entry_price
        and before_breakeven
    ):
        raise GuardViolation(
            f"short stop {position.stop_loss:.2f} is at or below entry "
            f"{position.entry_price:.2f} before break-even"
        )


def assert_stop_not_widened(position: Position, new_stop: float) -> None:
    """A stop may only ever move toward price, never away from it."""
    if position.side is Side.LONG and new_stop < position.stop_loss:
        raise GuardViolation(
            f"refusing to widen long stop {position.stop_loss:.2f} -> {new_stop:.2f}"
        )
    if position.side is Side.SHORT and new_stop > position.stop_loss:
        raise GuardViolation(
            f"refusing to widen short stop {position.stop_loss:.2f} -> {new_stop:.2f}"
        )


def assert_risk_within_budget(
    risk_amount: float, equity: float, max_pct: float, tolerance: float = 1e-6
) -> None:
    """Final check that a sized position really does risk what it claims to."""
    if equity <= 0:
        raise GuardViolation("equity must be positive")
    pct = risk_amount / equity
    if pct > max_pct + tolerance:
        raise GuardViolation(
            f"position risks {pct:.3%} of equity, above the {max_pct:.3%} budget"
        )


def assert_reward_risk(entry: float, stop: float, target: float, minimum: float) -> None:
    """Reject a trade whose target does not justify its stop."""
    risk = abs(entry - stop)
    if risk <= 0:
        raise GuardViolation("stop distance is zero")
    rr = abs(target - entry) / risk
    if rr < minimum:
        raise GuardViolation(f"reward:risk {rr:.2f} is below the {minimum:.2f} minimum")


def validate_position(position: Position, max_risk_pct: float, equity: float) -> None:
    """Run every applicable invariant against a position about to be opened."""
    assert_stop_present(position)
    risk_amount = position.risk_per_unit * position.quantity
    assert_risk_within_budget(risk_amount, equity, max_risk_pct)
    if position.take_profits:
        assert_reward_risk(
            position.entry_price,
            position.initial_stop_loss,
            position.take_profits[-1].price,
            1.0,  # structural sanity only; the strategy enforces the real floor
        )

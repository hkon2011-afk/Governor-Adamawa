"""The confluence strategy.

Decision flow for every closed entry-timeframe bar:

1. **Mandatory gates** (:mod:`btcbot.strategy.filters`) -- trend alignment
   across 4H and 1H, ADX trend strength, a volatility band, a volume floor,
   session and news blackouts. Any failure ends the evaluation. These are vetoes
   and cannot be outvoted.
2. **Scored conditions** -- ten independent entry-quality checks. At least
   ``min_conditions`` (default 5) must agree before a trade is proposed.
3. **Trade construction** -- ATR/structure stop, scaled take-profit ladder,
   and a hard reward:risk floor. A setup that cannot offer the configured R:R
   after accounting for overhead structure is discarded, however good it looks.

Why gates *and* a score, rather than one long list of ANDs: the gates encode
"conditions under which this system has no edge at all", while the score encodes
"how much evidence there is for this particular entry". Merging them would let a
strong momentum reading talk the bot into trading a news spike.
"""

from __future__ import annotations

from datetime import datetime

from btcbot.config import RiskSettings, StrategySettings
from btcbot.core.enums import Side, SignalKind
from btcbot.core.models import ConditionResult, Signal
from btcbot.indicators.structure import nearest_level
from btcbot.logging_setup import get_logger
from btcbot.strategy.context import MarketContext, Trend
from btcbot.strategy.filters import FilterResult, MarketFilter

log = get_logger("strategy.confluence")

# Buffer placed beyond a structural level when anchoring a stop, expressed in
# ATRs. Stops sitting exactly on an obvious swing low get hunted.
STRUCTURE_STOP_BUFFER_ATR = 0.25

# A structural stop is only used if it is no wider than this multiple of the
# ATR stop. Beyond that the swing is too far away to size a sane position.
MAX_STRUCTURE_STOP_RATIO = 1.5

# A structural level only caps a take-profit target if it has been tested at
# least this many times and sits at least this many R beyond the entry.
MIN_BARRIER_TOUCHES = 2
MIN_BARRIER_DISTANCE_R = 1.0


class ConfluenceStrategy:
    """Multi-timeframe, multi-indicator confluence strategy for BTC/USDT."""

    def __init__(self, cfg: StrategySettings, risk: RiskSettings) -> None:
        self.cfg = cfg
        self.risk = risk
        self.filters = MarketFilter(cfg)

        # A requirement that exceeds the number of enabled conditions would
        # make entries impossible; clamp loudly rather than never trading.
        available = 8 + int(cfg.use_vwap) + int(cfg.use_bollinger)
        self.required_conditions = min(cfg.min_conditions, available)
        if self.required_conditions < cfg.min_conditions:
            log.warning(
                "min_conditions=%d exceeds the %d enabled conditions; using %d",
                cfg.min_conditions, available, self.required_conditions,
            )

    # --- scored conditions ------------------------------------------------

    def _score_long(self, ctx: MarketContext) -> list[ConditionResult]:
        """Ten independent bullish-entry checks."""
        e = ctx.entry
        c: list[ConditionResult] = []

        # 1. Entry-timeframe EMA stack agrees with the higher-timeframe trend.
        ok = e.close > e.ema_fast and e.ema_fast > e.ema_slow
        c.append(ConditionResult(
            "ema_alignment", ok,
            f"close {e.close:.2f} vs EMA{self.cfg.ema_fast} {e.ema_fast:.2f} "
            f"vs EMA{self.cfg.ema_slow} {e.ema_slow:.2f}",
        ))

        # 2. RSI constructive but not yet overbought, and turning up.
        #    The upper bound matters: buying RSI 80 in an uptrend is buying the
        #    part of the move that mean-reverts.
        ok = self.cfg.rsi_long_min <= e.rsi <= self.cfg.rsi_long_max and e.rsi_rising
        c.append(ConditionResult(
            "rsi_zone", ok,
            f"RSI {e.rsi:.1f} (band {self.cfg.rsi_long_min:.0f}-{self.cfg.rsi_long_max:.0f}, "
            f"{'rising' if e.rsi_rising else 'falling'})",
        ))

        # 3. MACD above signal with an expanding histogram.
        c.append(ConditionResult(
            "macd_momentum", e.macd_bullish,
            f"hist {e.macd_hist:+.2f} (prev {e.macd_hist_prev:+.2f})",
        ))

        # 4. Participation confirms the move.
        ok = e.volume_ratio >= self.cfg.volume_surge_ratio
        c.append(ConditionResult(
            "volume_surge", ok,
            f"{e.volume_ratio:.2f}x average (need {self.cfg.volume_surge_ratio:.2f}x)",
        ))

        # 5. Not chasing: price is still near the fast EMA rather than extended.
        dist = e.distance_from_ema_atr
        ok = dist <= self.cfg.pullback_atr_max
        c.append(ConditionResult(
            "pullback_quality", ok,
            f"{dist:.2f} ATR from EMA{self.cfg.ema_fast} (max {self.cfg.pullback_atr_max:.2f})",
        ))

        # 6. A support level sits just underneath -- somewhere for the stop to
        #    hide behind, and a level buyers have previously defended.
        support = nearest_level(e.supports, e.close, below=True)
        ok = False
        detail = "no support below"
        if support and e.atr > 0:
            dist_atr = (e.close - support.price) / e.atr
            ok = dist_atr <= self.cfg.sr_proximity_atr
            detail = f"support {support.price:.2f} is {dist_atr:.2f} ATR below ({support.touches} touches)"
        c.append(ConditionResult("support_confluence", ok, detail))

        # 7. Above session VWAP -- the day's average buyer is in profit.
        if self.cfg.use_vwap:
            ok = e.close > e.vwap
            c.append(ConditionResult(
                "vwap_position", ok, f"close {e.close:.2f} vs VWAP {e.vwap:.2f}"
            ))

        # 8. Room left inside the Bollinger envelope.
        if self.cfg.use_bollinger:
            ok = e.close < e.bb_upper if e.bb_upper == e.bb_upper else False
            c.append(ConditionResult(
                "bollinger_room", ok, f"close {e.close:.2f} vs upper band {e.bb_upper:.2f}"
            ))

        # 9. The signal bar itself closed strongly.
        pos = e.close_position_in_range
        ok = e.candle.is_bullish and pos >= 0.6
        c.append(ConditionResult(
            "candle_confirmation", ok,
            f"{'bullish' if e.candle.is_bullish else 'bearish'} close at {pos:.0%} of range",
        ))

        # 10. Higher highs and higher lows on the entry timeframe.
        ok = e.structure is Side.LONG
        c.append(ConditionResult(
            "market_structure", ok,
            f"structure={e.structure.value if e.structure else 'mixed'}",
        ))
        return c

    def _score_short(self, ctx: MarketContext) -> list[ConditionResult]:
        """Mirror of :meth:`_score_long`. Only used when shorts are enabled."""
        e = ctx.entry
        c: list[ConditionResult] = []

        ok = e.close < e.ema_fast and e.ema_fast < e.ema_slow
        c.append(ConditionResult(
            "ema_alignment", ok,
            f"close {e.close:.2f} vs EMA{self.cfg.ema_fast} {e.ema_fast:.2f} "
            f"vs EMA{self.cfg.ema_slow} {e.ema_slow:.2f}",
        ))

        ok = self.cfg.rsi_short_min <= e.rsi <= self.cfg.rsi_short_max and not e.rsi_rising
        c.append(ConditionResult(
            "rsi_zone", ok,
            f"RSI {e.rsi:.1f} (band {self.cfg.rsi_short_min:.0f}-{self.cfg.rsi_short_max:.0f}, "
            f"{'rising' if e.rsi_rising else 'falling'})",
        ))

        c.append(ConditionResult(
            "macd_momentum", e.macd_bearish,
            f"hist {e.macd_hist:+.2f} (prev {e.macd_hist_prev:+.2f})",
        ))

        ok = e.volume_ratio >= self.cfg.volume_surge_ratio
        c.append(ConditionResult(
            "volume_surge", ok,
            f"{e.volume_ratio:.2f}x average (need {self.cfg.volume_surge_ratio:.2f}x)",
        ))

        dist = e.distance_from_ema_atr
        ok = dist <= self.cfg.pullback_atr_max
        c.append(ConditionResult(
            "pullback_quality", ok,
            f"{dist:.2f} ATR from EMA{self.cfg.ema_fast} (max {self.cfg.pullback_atr_max:.2f})",
        ))

        resistance = nearest_level(e.resistances, e.close, below=False)
        ok = False
        detail = "no resistance above"
        if resistance and e.atr > 0:
            dist_atr = (resistance.price - e.close) / e.atr
            ok = dist_atr <= self.cfg.sr_proximity_atr
            detail = (
                f"resistance {resistance.price:.2f} is {dist_atr:.2f} ATR above "
                f"({resistance.touches} touches)"
            )
        c.append(ConditionResult("support_confluence", ok, detail))

        if self.cfg.use_vwap:
            ok = e.close < e.vwap
            c.append(ConditionResult(
                "vwap_position", ok, f"close {e.close:.2f} vs VWAP {e.vwap:.2f}"
            ))

        if self.cfg.use_bollinger:
            ok = e.close > e.bb_lower if e.bb_lower == e.bb_lower else False
            c.append(ConditionResult(
                "bollinger_room", ok, f"close {e.close:.2f} vs lower band {e.bb_lower:.2f}"
            ))

        pos = e.close_position_in_range
        ok = not e.candle.is_bullish and pos <= 0.4
        c.append(ConditionResult(
            "candle_confirmation", ok,
            f"{'bullish' if e.candle.is_bullish else 'bearish'} close at {pos:.0%} of range",
        ))

        ok = e.structure is Side.SHORT
        c.append(ConditionResult(
            "market_structure", ok,
            f"structure={e.structure.value if e.structure else 'mixed'}",
        ))
        return c

    # --- trade construction ------------------------------------------------

    def compute_stop(self, ctx: MarketContext, side: Side) -> float:
        """Place the initial stop beyond both the ATR envelope and structure.

        Two candidates are considered:

        * **ATR stop** -- ``entry -/+ atr_stop_multiplier * ATR``. Scales with
          current volatility, so the same setup gets a wider stop in a wild
          market and a tighter one in a quiet market.
        * **Structure stop** -- just beyond the most recent confirmed swing,
          plus a buffer, because that is the price level that would actually
          invalidate the trade idea.

        The wider of the two wins, so the stop is never inside obvious noise --
        but only up to :data:`MAX_STRUCTURE_STOP_RATIO`, past which the swing is
        too distant and the ATR stop is used instead.
        """
        e = ctx.entry
        price = e.close
        atr_distance = self.risk.atr_stop_multiplier * e.atr
        atr_stop = price - atr_distance if side is Side.LONG else price + atr_distance

        if side is Side.LONG:
            level = nearest_level(e.supports, price, below=True)
            if level is None:
                return atr_stop
            structure_stop = level.price - STRUCTURE_STOP_BUFFER_ATR * e.atr
            if price - structure_stop > atr_distance * MAX_STRUCTURE_STOP_RATIO:
                return atr_stop
            return min(atr_stop, structure_stop)

        level = nearest_level(e.resistances, price, below=False)
        if level is None:
            return atr_stop
        structure_stop = level.price + STRUCTURE_STOP_BUFFER_ATR * e.atr
        if structure_stop - price > atr_distance * MAX_STRUCTURE_STOP_RATIO:
            return atr_stop
        return max(atr_stop, structure_stop)

    def compute_targets(
        self, ctx: MarketContext, side: Side, entry: float, stop: float
    ) -> list[float]:
        """Build the take-profit ladder from R multiples, then cap it at the
        first meaningful structure in the way.

        This is the "dynamic take-profit" half of the system: a mechanical 3R
        target sitting just beyond a heavily-tested resistance is a target that
        rarely fills. Capping the final leg just short of that level converts a
        theoretical 3R into an achievable one -- and if the capped target no
        longer clears :attr:`RiskSettings.min_reward_risk`, the caller rejects
        the setup entirely.
        """
        risk_unit = abs(entry - stop)
        if risk_unit <= 0:
            return []

        sign = side.sign
        targets = [entry + sign * r * risk_unit for r in self.risk.take_profit_r_multiples]

        # Only *well-tested* levels that sit meaningfully beyond the entry are
        # worth respecting. A single-touch level, or one sitting less than 1R
        # away, is noise the move is about to trade through -- capping the
        # target there would reject good setups for no reason.
        levels = [
            lv
            for lv in (ctx.entry.resistances if side is Side.LONG else ctx.entry.supports)
            if lv.touches >= MIN_BARRIER_TOUCHES
            and abs(lv.price - entry) >= MIN_BARRIER_DISTANCE_R * risk_unit
        ]
        barrier = nearest_level(levels, entry, below=(side is Side.SHORT))
        if barrier is not None:
            buffer = STRUCTURE_STOP_BUFFER_ATR * ctx.entry.atr
            capped = barrier.price - sign * buffer
            final = targets[-1]
            # Only cap when the barrier genuinely sits between entry and target.
            if (side is Side.LONG and entry < capped < final) or (
                side is Side.SHORT and final < capped < entry
            ):
                targets[-1] = capped
                # Keep the ladder monotonic after capping.
                for i in range(len(targets) - 2, -1, -1):
                    if (side is Side.LONG and targets[i] >= targets[i + 1]) or (
                        side is Side.SHORT and targets[i] <= targets[i + 1]
                    ):
                        targets[i] = targets[i + 1] - sign * 0.5 * risk_unit
        return targets

    # --- public API --------------------------------------------------------

    def evaluate(self, ctx: MarketContext, now: datetime | None = None) -> Signal:
        """Produce a :class:`Signal` for the current bar.

        Always returns a Signal -- never ``None`` -- so that the reason for
        *not* trading is recorded just as thoroughly as a reason for trading.
        That log is what makes the system debuggable six months later.
        """
        now = now or ctx.timestamp
        base = Signal(
            kind=SignalKind.NONE,
            timestamp=now,
            price=ctx.price,
            atr=ctx.entry.atr,
            stop_loss=0.0,
            required_score=self.required_conditions,
        )

        # Step 1: mandatory gates.
        filter_result: FilterResult = self.filters.evaluate(ctx, now)
        base.meta["filters"] = filter_result.checks
        if not filter_result.passed:
            base.rejected_by = filter_result.rejection
            return base

        # Step 2: direction from the aligned higher-timeframe trend.
        trend = ctx.aligned_trend
        side = trend.side
        if side is None:
            base.rejected_by = "no directional bias"
            return base
        if side is Side.SHORT and not self.cfg.allow_shorts:
            base.rejected_by = "short setups disabled (spot account)"
            return base

        # Step 3: score the entry-quality conditions.
        conditions = self._score_long(ctx) if side is Side.LONG else self._score_short(ctx)
        score = sum(1 for c in conditions if c.passed)
        base.conditions = conditions
        base.score = score

        if score < self.required_conditions:
            base.rejected_by = f"only {score}/{self.required_conditions} conditions aligned"
            return base

        # Step 4: build the trade and enforce the reward:risk floor.
        entry_price = ctx.price
        stop = self.compute_stop(ctx, side)
        risk_unit = abs(entry_price - stop)
        if risk_unit <= 0:
            base.rejected_by = "degenerate stop distance"
            return base

        targets = self.compute_targets(ctx, side, entry_price, stop)
        if not targets:
            base.rejected_by = "no valid take-profit targets"
            return base

        reward_risk = abs(targets[-1] - entry_price) / risk_unit
        if reward_risk < self.risk.min_reward_risk:
            base.rejected_by = (
                f"reward:risk {reward_risk:.2f} below minimum {self.risk.min_reward_risk:.2f}"
            )
            base.stop_loss = stop
            base.take_profits = targets
            return base

        signal = Signal(
            kind=SignalKind.LONG if side is Side.LONG else SignalKind.SHORT,
            timestamp=now,
            price=entry_price,
            atr=ctx.entry.atr,
            stop_loss=stop,
            take_profits=targets,
            conditions=conditions,
            score=score,
            required_score=self.required_conditions,
            meta={
                "filters": filter_result.checks,
                "htf_trend": ctx.htf.trend.value,
                "mtf_trend": ctx.mtf.trend.value,
                "adx": round(ctx.mtf.adx, 2),
                "atr_pct": round(ctx.entry.atr_pct, 5),
                "reward_risk": round(reward_risk, 2),
                "volume_ratio": round(ctx.entry.volume_ratio, 2),
            },
        )
        log.info(
            "signal %s @ %.2f | %d/%d conditions | R:R %.2f | stop %.2f | targets %s",
            signal.kind.value, entry_price, score, self.required_conditions,
            reward_risk, stop, [round(t, 2) for t in targets],
        )
        return signal

    def should_exit_on_trend_flip(self, ctx: MarketContext, side: Side) -> bool:
        """Whether an open position's thesis has been invalidated.

        Only the higher timeframe is consulted. Reacting to every 15-minute
        wobble would defeat the point of a higher-timeframe system, but holding
        a long after the 4H has turned bearish is holding a position the
        strategy would never open.
        """
        htf = ctx.htf.trend
        if side is Side.LONG:
            return htf is Trend.BEAR
        return htf is Trend.BULL

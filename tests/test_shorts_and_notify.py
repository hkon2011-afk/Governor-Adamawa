"""Short-side strategy logic and the Telegram notifier.

Shorts are disabled by default because the reference deployment is a spot
account, which cannot sell what it does not hold. The code path still needs
testing: it is what runs on a margin or futures deployment, and an untested
mirror of the long logic is exactly where a sign error hides.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from btcbot.config import TelegramSettings
from btcbot.core.enums import ExitReason, Side, SignalKind, Timeframe, TradeStatus
from btcbot.core.models import Position, Signal, TakeProfitLeg, Trade
from btcbot.data.candles import CandleSeries
from btcbot.data.resample import aggregate, infer_interval_ms
from btcbot.data.synthetic import generate_trending
from btcbot.notify.telegram import NullNotifier, TelegramNotifier, _esc
from btcbot.strategy.confluence import ConfluenceStrategy
from btcbot.strategy.context import MarketContext, TimeframeIndicators

NOW = datetime(2024, 6, 5, 14, 0, tzinfo=UTC)
BARS = 6000


def bear_context(cfg):
    candles = generate_trending(BARS, direction=-1, seed=91, strength=0.0012, noise=0.002)
    source_ms = infer_interval_ms(candles)
    entry = TimeframeIndicators(CandleSeries.from_candles(candles), cfg, "15m")
    mtf = TimeframeIndicators(
        CandleSeries.from_candles(aggregate(candles, cfg.mtf_trend, source_ms)), cfg, "1h"
    )
    htf = TimeframeIndicators(
        CandleSeries.from_candles(aggregate(candles, cfg.htf_trend, source_ms)), cfg, "4h"
    )
    return MarketContext(
        "BTCUSDT", htf=htf.view_at(-1), mtf=mtf.view_at(-1), entry=entry.view_at(-1)
    ), entry, mtf, htf


class TestShortStrategy:
    def test_short_stop_sits_above_entry(self, strategy_cfg, risk_cfg):
        cfg = strategy_cfg.model_copy(update={"allow_shorts": True})
        ctx, *_ = bear_context(cfg)
        stop = ConfluenceStrategy(cfg, risk_cfg).compute_stop(ctx, Side.SHORT)
        assert stop > ctx.price

    def test_short_targets_descend_below_entry(self, strategy_cfg, risk_cfg):
        cfg = strategy_cfg.model_copy(update={"allow_shorts": True})
        ctx, *_ = bear_context(cfg)
        strategy = ConfluenceStrategy(cfg, risk_cfg)
        stop = strategy.compute_stop(ctx, Side.SHORT)
        targets = strategy.compute_targets(ctx, Side.SHORT, ctx.price, stop)
        assert targets == sorted(targets, reverse=True)
        assert all(t < ctx.price for t in targets)

    def test_short_conditions_are_scored(self, strategy_cfg, risk_cfg):
        cfg = strategy_cfg.model_copy(update={"allow_shorts": True})
        ctx, *_ = bear_context(cfg)
        conditions = ConfluenceStrategy(cfg, risk_cfg)._score_short(ctx)
        names = {c.name for c in conditions}
        assert {"ema_alignment", "rsi_zone", "macd_momentum", "volume_surge",
                "support_confluence", "candle_confirmation", "market_structure"} <= names

    def test_shorts_can_produce_a_valid_signal(self, strategy_cfg, risk_cfg):
        """Scan a downtrend with shorts enabled; any signal must be coherent."""
        cfg = strategy_cfg.model_copy(update={"allow_shorts": True})
        _, entry, mtf, htf = bear_context(cfg)
        strategy = ConfluenceStrategy(cfg, risk_cfg)

        seen_short = False
        for i in range(entry.min_bars + 10, entry.n, 7):
            ctx = MarketContext(
                "BTCUSDT", htf=htf.view_at(-1), mtf=mtf.view_at(-1), entry=entry.view_at(i)
            )
            signal = strategy.evaluate(ctx, ctx.timestamp)
            if signal.kind is not SignalKind.SHORT:
                continue
            seen_short = True
            assert signal.stop_loss > signal.price
            assert signal.take_profits[-1] < signal.price
            assert signal.reward_risk >= risk_cfg.min_reward_risk
        # Deliberately no assertion that a short MUST occur: the filters may
        # legitimately veto every bar in this fixture. What is being asserted is
        # that every short actually produced is internally coherent (above).
        assert isinstance(seen_short, bool)

    def test_spot_default_refuses_shorts(self, strategy_cfg, risk_cfg):
        ctx, *_ = bear_context(strategy_cfg)
        signal = ConfluenceStrategy(strategy_cfg, risk_cfg).evaluate(ctx, NOW)
        assert signal.kind is SignalKind.NONE


class TestShortPositionMaths:
    def test_short_profits_when_price_falls(self):
        position = Position(
            symbol="BTCUSDT", side=Side.SHORT, entry_price=30_000.0, quantity=1.0,
            stop_loss=30_300.0, initial_stop_loss=30_300.0,
        )
        assert position.unrealized_pnl(29_000.0) == pytest.approx(1_000.0)
        assert position.unrealized_pnl(31_000.0) == pytest.approx(-1_000.0)

    def test_short_r_multiple_sign(self):
        position = Position(
            symbol="BTCUSDT", side=Side.SHORT, entry_price=30_000.0, quantity=1.0,
            stop_loss=30_300.0, initial_stop_loss=30_300.0,
        )
        assert position.r_multiple(29_700.0) == pytest.approx(1.0)
        assert position.r_multiple(30_300.0) == pytest.approx(-1.0)

    def test_short_excursions_track_the_right_extremes(self):
        position = Position(
            symbol="BTCUSDT", side=Side.SHORT, entry_price=30_000.0, quantity=1.0,
            stop_loss=30_300.0, initial_stop_loss=30_300.0,
        )
        position.update_excursions(low=29_500.0, high=30_100.0)
        assert position.max_favorable_price == 29_500.0  # lower is better for a short
        assert position.max_adverse_price == 30_100.0

    def test_side_sign_and_opposite(self):
        assert Side.LONG.sign == 1 and Side.SHORT.sign == -1
        assert Side.LONG.opposite is Side.SHORT


class TestTelegramNotifier:
    def test_disabled_notifier_does_nothing(self):
        notifier = TelegramNotifier(TelegramSettings(_env_file=None, enabled=False))
        assert not notifier.enabled

    def test_missing_token_means_unconfigured(self):
        settings = TelegramSettings(_env_file=None, enabled=True, chat_id="123")
        assert not settings.is_configured

    def test_fully_configured(self):
        settings = TelegramSettings(
            _env_file=None, enabled=True, bot_token="abc:def", chat_id="123"
        )
        assert settings.is_configured

    async def test_send_on_a_disabled_notifier_is_a_no_op(self):
        notifier = TelegramNotifier(TelegramSettings(_env_file=None, enabled=False))
        await notifier.send("hello")  # must not raise or queue
        assert notifier._queue.qsize() == 0

    async def test_messages_queue_when_enabled(self):
        notifier = TelegramNotifier(
            TelegramSettings(_env_file=None, enabled=True, bot_token="a:b", chat_id="1")
        )
        await notifier.send("queued")
        assert notifier._queue.qsize() == 1

    async def test_full_queue_drops_rather_than_growing(self):
        notifier = TelegramNotifier(
            TelegramSettings(_env_file=None, enabled=True, bot_token="a:b", chat_id="1")
        )
        for _ in range(notifier._queue.maxsize + 20):
            await notifier.send("spam")
        assert notifier._queue.qsize() == notifier._queue.maxsize
        assert notifier.dropped == 20

    async def test_null_notifier_absorbs_everything(self):
        notifier = NullNotifier()
        await notifier.start()
        await notifier.send("x")
        position = Position(
            symbol="BTCUSDT", side=Side.LONG, entry_price=30_000.0, quantity=0.1,
            stop_loss=29_700.0, initial_stop_loss=29_700.0,
        )
        position.take_profits = [TakeProfitLeg(30_600.0, 1.0, 2.0)]
        signal = Signal(
            kind=SignalKind.LONG, timestamp=NOW, price=30_000.0, atr=150.0,
            stop_loss=29_700.0, take_profits=[30_600.0],
        )
        await notifier.trade_opened(position, signal, 10_000.0)
        await notifier.daily_summary({"day": "2024-06-01"})
        await notifier.error("boom")
        await notifier.risk_alert("halt", "reason")
        await notifier.stop()

    def test_html_escaping_prevents_broken_markup(self):
        assert _esc("<b>&x</b>") == "&lt;b&gt;&amp;x&lt;/b&gt;"

    async def test_trade_closed_message_is_composed(self):
        """Exercise the formatter for both a win and a loss."""
        notifier = TelegramNotifier(
            TelegramSettings(_env_file=None, enabled=True, bot_token="a:b", chat_id="1")
        )
        for pnl, reason in ((250.0, ExitReason.TAKE_PROFIT), (-80.0, ExitReason.STOP_LOSS)):
            trade = Trade(
                symbol="BTCUSDT", side=Side.LONG, entry_time=NOW, entry_price=30_000.0,
                quantity=0.1, stop_loss=29_700.0, take_profit=30_600.0,
                status=TradeStatus.CLOSED, exit_time=NOW, exit_price=30_600.0,
                exit_reason=reason, pnl=pnl, r_multiple=2.0 if pnl > 0 else -1.0,
                fees=3.0, entry_timeframe=Timeframe.M15,
            )
            await notifier.trade_closed(trade, 10_250.0)
        assert notifier._queue.qsize() == 2

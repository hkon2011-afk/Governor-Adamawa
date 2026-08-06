"""Exchange-layer tests: paper broker, symbol filters, signing and rate limiting.

Network calls are never made. The signing and error-mapping logic is tested
against the documented Binance contract using fabricated payloads, which is the
only way to test them deterministically.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
from urllib.parse import urlencode

import pytest

from btcbot.config import BinanceSettings, ExecutionSettings
from btcbot.core.enums import OrderSide, OrderStatus, OrderType
from btcbot.core.exceptions import (
    AuthenticationError,
    ExchangeUnavailable,
    InsufficientBalance,
    OrderRejected,
    RateLimitError,
)
from btcbot.core.models import SymbolFilters
from btcbot.exchange.base import BookTicker
from btcbot.exchange.binance_client import BinanceClient, WeightLimiter
from btcbot.exchange.paper import PaperBroker
from btcbot.execution.order_router import close_side, make_client_order_id
from tests.conftest import make_candle


@pytest.fixture
def paper() -> PaperBroker:
    broker = PaperBroker(
        starting_balance=10_000.0,
        execution=ExecutionSettings(_env_file=None, taker_fee=0.001, slippage_bps=2.0),
        symbol="BTCUSDT",
        filters=SymbolFilters(step_size=0.00001, min_qty=0.00001, min_notional=10.0),
    )
    broker.last_price = 30_000.0
    return broker


class TestSymbolFilters:
    def test_quantity_is_floored_to_the_step(self):
        filters = SymbolFilters(step_size=0.001)
        assert filters.round_qty(0.123456) == pytest.approx(0.123)

    def test_price_is_floored_to_the_tick(self):
        filters = SymbolFilters(tick_size=0.01)
        assert filters.round_price(30_000.126) == pytest.approx(30_000.12)

    def test_rounding_never_increases_size(self):
        """Rounding up would silently exceed the risk budget."""
        filters = SymbolFilters(step_size=0.001)
        assert filters.round_qty(0.1999) <= 0.1999

    def test_min_notional_is_enforced(self):
        filters = SymbolFilters(min_notional=10.0, min_qty=0.00001)
        assert not filters.is_valid_order(0.0001, 50.0)  # $0.005 notional
        assert filters.is_valid_order(0.001, 30_000.0)

    def test_min_quantity_is_enforced(self):
        filters = SymbolFilters(min_qty=0.001, min_notional=1.0)
        assert not filters.is_valid_order(0.0001, 30_000.0)


class TestPaperBroker:
    async def test_market_buy_debits_quote_and_credits_base(self, paper):
        order = await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        assert order.status is OrderStatus.FILLED
        assert paper.base_balance == pytest.approx(0.1)
        assert paper.quote_balance < 10_000.0

    async def test_slippage_moves_the_fill_against_you(self, paper):
        buy = await paper.market_order("BTCUSDT", OrderSide.BUY, 0.01)
        assert buy.average_price > 30_000.0, "a buy must fill above the reference price"

    async def test_fees_are_charged(self, paper):
        order = await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        assert order.fee == pytest.approx(order.average_price * 0.1 * 0.001)

    async def test_cannot_spend_more_than_the_balance(self, paper):
        with pytest.raises(InsufficientBalance):
            await paper.market_order("BTCUSDT", OrderSide.BUY, 1.0)  # $30k on $10k

    async def test_cannot_sell_what_is_not_held(self, paper):
        with pytest.raises(InsufficientBalance):
            await paper.market_order("BTCUSDT", OrderSide.SELL, 0.5)

    async def test_order_below_min_notional_is_rejected(self, paper):
        with pytest.raises(OrderRejected):
            await paper.market_order("BTCUSDT", OrderSide.BUY, 0.0000001)

    async def test_round_trip_costs_two_fees(self, paper):
        start = paper.quote_balance
        await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        await paper.market_order("BTCUSDT", OrderSide.SELL, 0.1)
        assert paper.quote_balance < start, "a flat round trip must lose fees and spread"

    async def test_stop_order_rests_until_triggered(self, paper):
        await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        stop = await paper.stop_loss_order(
            "BTCUSDT", OrderSide.SELL, 0.1, 29_000.0, 28_950.0
        )
        assert stop.status is OrderStatus.NEW
        assert len(await paper.open_orders("BTCUSDT")) == 1

        # Price stays above the trigger: nothing happens.
        assert paper.update_price(29_500.0) == []
        # Price trades through it: the stop fills.
        filled = paper.update_price(28_900.0)
        assert len(filled) == 1
        assert filled[0].status is OrderStatus.FILLED
        assert paper.base_balance == pytest.approx(0.0)

    async def test_stop_triggers_on_the_bar_low_not_just_the_close(self, paper):
        """A wick through the stop must fill even if the close recovers."""
        await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        await paper.stop_loss_order("BTCUSDT", OrderSide.SELL, 0.1, 29_000.0, 28_950.0)
        candle = make_candle(open_=29_500.0, high=29_600.0, low=28_800.0, close=29_400.0)
        assert len(paper.update_price(29_400.0, candle)) == 1

    async def test_cancel_removes_the_resting_order(self, paper):
        await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        stop = await paper.stop_loss_order(
            "BTCUSDT", OrderSide.SELL, 0.1, 29_000.0, 28_950.0
        )
        await paper.cancel_order("BTCUSDT", stop.order_id)
        assert await paper.open_orders("BTCUSDT") == []
        assert paper.update_price(28_000.0) == []

    async def test_equity_marks_the_base_holding(self, paper):
        await paper.market_order("BTCUSDT", OrderSide.BUY, 0.1)
        assert paper.equity(31_000.0) > paper.equity(29_000.0)

    async def test_book_ticker_crosses_the_spread(self, paper):
        paper.update_book(BookTicker("BTCUSDT", 29_990.0, 1.0, 30_010.0, 1.0))
        order = await paper.market_order("BTCUSDT", OrderSide.BUY, 0.01)
        assert order.average_price >= 30_010.0, "a buy lifts the ask"

    async def test_unknown_order_lookup_raises(self, paper):
        with pytest.raises(OrderRejected):
            await paper.get_order("BTCUSDT", "nope")


class TestSigning:
    def test_signature_matches_the_binance_spec(self):
        settings = BinanceSettings(
            _env_file=None, api_key="testkey", api_secret="testsecret"
        )
        client = BinanceClient(settings)
        params = {"symbol": "BTCUSDT", "side": "BUY", "timestamp": 1_600_000_000_000}
        signature = client._sign(params)
        expected = hmac.new(
            b"testsecret", urlencode(params).encode(), hashlib.sha256
        ).hexdigest()
        assert signature == expected

    def test_signing_without_credentials_raises(self):
        client = BinanceClient(BinanceSettings(_env_file=None))
        with pytest.raises(AuthenticationError):
            client._sign({"a": 1})

    def test_secrets_are_not_in_repr(self):
        settings = BinanceSettings(
            _env_file=None, api_key="SUPERSECRETKEY", api_secret="SUPERSECRETVALUE"
        )
        assert "SUPERSECRETVALUE" not in repr(settings)
        assert "SUPERSECRETKEY" not in repr(settings)

    def test_testnet_selects_the_testnet_urls(self):
        assert "testnet" in BinanceSettings(_env_file=None, testnet=True).rest_base_url
        assert "testnet" not in BinanceSettings(_env_file=None, testnet=False).rest_base_url


class TestErrorMapping:
    @pytest.fixture
    def client(self) -> BinanceClient:
        return BinanceClient(BinanceSettings(_env_file=None))

    def test_insufficient_balance_code(self, client):
        with pytest.raises(InsufficientBalance):
            client._raise_for_payload(400, {"code": -2010, "msg": "Account has insufficient balance"})

    def test_bad_signature_is_fatal(self, client):
        with pytest.raises(AuthenticationError):
            client._raise_for_payload(401, {"code": -1022, "msg": "Signature invalid"})

    def test_rate_limit_is_transient(self, client):
        with pytest.raises(RateLimitError):
            client._raise_for_payload(429, {"code": -1003, "msg": "Too many requests"})

    def test_server_error_is_transient(self, client):
        with pytest.raises(ExchangeUnavailable):
            client._raise_for_payload(503, {"code": -1000, "msg": "Service unavailable"})

    def test_other_errors_become_rejections(self, client):
        with pytest.raises(OrderRejected):
            client._raise_for_payload(400, {"code": -1013, "msg": "Invalid quantity"})


class TestOrderParsing:
    def test_average_price_comes_from_the_quote_total(self):
        """Market orders must report the real fill, not the requested price."""
        result = BinanceClient._to_order_result({
            "orderId": 1, "clientOrderId": "abc", "symbol": "BTCUSDT", "side": "BUY",
            "type": "MARKET", "status": "FILLED", "origQty": "0.5",
            "executedQty": "0.5", "cummulativeQuoteQty": "15100.0", "price": "0",
            "fills": [{"commission": "0.015", "commissionAsset": "USDT"}],
        })
        assert result.average_price == pytest.approx(30_200.0)
        assert result.fee == pytest.approx(0.015)
        assert result.is_filled

    def test_unfilled_order_is_active(self):
        result = BinanceClient._to_order_result({
            "orderId": 2, "clientOrderId": "d", "symbol": "BTCUSDT", "side": "SELL",
            "type": "STOP_LOSS_LIMIT", "status": "NEW", "origQty": "0.5",
            "executedQty": "0", "cummulativeQuoteQty": "0", "price": "29000",
        })
        assert result.is_active and not result.is_filled


class TestWeightLimiter:
    async def test_allows_requests_inside_the_budget(self):
        limiter = WeightLimiter(100)
        for _ in range(10):
            await asyncio.wait_for(limiter.acquire(5), timeout=1.0)
        assert limiter.used == 50

    async def test_adopts_the_exchange_reported_weight(self):
        limiter = WeightLimiter(1_000)
        limiter.report_used(900)
        assert limiter.used >= 900


class TestOrderRouterHelpers:
    def test_client_order_ids_are_unique_and_legal(self):
        ids = {make_client_order_id("entry") for _ in range(200)}
        assert len(ids) == 200
        for oid in ids:
            assert len(oid) <= 36
            assert all(c.isalnum() or c in "-_" for c in oid)

    def test_close_side_inverts_the_position(self):
        from btcbot.core.enums import Side

        assert close_side(Side.LONG) is OrderSide.SELL
        assert close_side(Side.SHORT) is OrderSide.BUY


class TestOrderTypes:
    def test_enum_values_match_the_binance_api(self):
        assert OrderType.STOP_LOSS_LIMIT.value == "STOP_LOSS_LIMIT"
        assert OrderSide.BUY.value == "BUY"
        assert OrderStatus.PARTIALLY_FILLED.value == "PARTIALLY_FILLED"

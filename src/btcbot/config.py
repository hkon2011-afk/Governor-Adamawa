"""Configuration, loaded from environment variables and/or a ``.env`` file.

Every tunable lives here. Nothing in the codebase reads ``os.environ`` directly,
so a config object can be constructed in tests without touching the environment.

Validation is strict on purpose: a typo in a risk limit should fail at startup,
not silently trade with a wrong number.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from btcbot.core.enums import Timeframe, TradingMode

PROJECT_ROOT = Path(__file__).resolve().parents[2]


class BinanceSettings(BaseSettings):
    """Binance API credentials and endpoints.

    Keys are held as :class:`SecretStr` so they never leak into logs or
    ``repr()`` output. They are only unwrapped at the moment of signing.
    """

    model_config = SettingsConfigDict(env_prefix="BINANCE_", extra="ignore")

    api_key: SecretStr = SecretStr("")
    api_secret: SecretStr = SecretStr("")
    testnet: bool = True
    recv_window_ms: int = Field(default=5_000, ge=1_000, le=60_000)
    # Binance spot allows 6000 request-weight/minute. Stay well under it.
    max_request_weight_per_minute: int = Field(default=1_100, ge=100, le=6_000)

    @property
    def rest_base_url(self) -> str:
        return "https://testnet.binance.vision" if self.testnet else "https://api.binance.com"

    @property
    def ws_base_url(self) -> str:
        return (
            "wss://stream.testnet.binance.vision/ws"
            if self.testnet
            else "wss://stream.binance.com:9443/ws"
        )

    @property
    def has_credentials(self) -> bool:
        return bool(self.api_key.get_secret_value() and self.api_secret.get_secret_value())


class RiskSettings(BaseSettings):
    """Hard risk limits. These are the guardrails that keep the account alive."""

    model_config = SettingsConfigDict(env_prefix="RISK_", extra="ignore")

    # --- Position sizing -------------------------------------------------
    risk_per_trade_pct: float = Field(default=0.0075, ge=0.001, le=0.01)
    """Fraction of equity risked per trade. Spec range is 0.5%-1%; default 0.75%."""

    max_position_pct: float = Field(default=0.95, gt=0.0, le=1.0)
    """Cap on notional as a fraction of equity.

    This interacts with ``risk_per_trade_pct`` in a way that is easy to get
    wrong, so it is worth stating plainly:

        required_notional = equity * risk_per_trade_pct / stop_distance_pct

    A 1.8-ATR stop on a 15-minute BTC chart is roughly 0.6% of price, so
    risking 0.75% of equity implies a notional of ~125% of equity -- impossible
    on a spot account. The cap then binds, and the *effective* risk becomes:

        effective_risk = min(risk_per_trade_pct, max_position_pct * stop_distance_pct)

    At the 0.95 default that is ~0.57%, which still sits inside the 0.5-1.0%
    target band. Lowering this value does not make the bot safer in the way it
    looks like it should: it shrinks the risk per trade while leaving the fixed
    per-round-trip fee untouched, so fees consume a larger share of every trade.
    Raising it concentrates more of the balance in one position and so increases
    exposure to a flash crash that jumps the stop. ``SizingResult.capped_by``
    records whenever this cap binds."""

    # --- Circuit breakers ------------------------------------------------
    max_daily_loss_pct: float = Field(default=0.02, gt=0.0, le=0.10)
    """Stop trading for the rest of the UTC day after losing this fraction."""

    max_consecutive_losses: int = Field(default=3, ge=1, le=20)
    """Pause after this many losing trades in a row."""

    loss_streak_cooldown_hours: float = Field(default=12.0, ge=0.0, le=168.0)
    """How long the loss-streak pause lasts before trading may resume."""

    max_open_positions: int = Field(default=1, ge=1, le=5)
    max_trades_per_day: int = Field(default=3, ge=1, le=50)
    """Anti-overtrading cap. Low by design: this system waits for A+ setups."""

    max_drawdown_pct: float = Field(default=0.15, gt=0.0, le=0.5)
    """Kill switch: halt entirely if equity falls this far below its peak."""

    # --- Stops and targets -----------------------------------------------
    atr_stop_multiplier: float = Field(default=1.8, ge=0.5, le=6.0)
    min_reward_risk: float = Field(default=2.0, ge=1.0, le=10.0)
    """Reject any setup whose final target is closer than this multiple of risk."""

    take_profit_r_multiples: list[float] = Field(default=[1.5, 3.0])
    take_profit_fractions: list[float] = Field(default=[0.5, 0.5])
    """Scaled exit ladder: close ``fraction`` of the original size at each R level."""

    breakeven_trigger_r: float = Field(default=1.0, ge=0.1, le=5.0)
    """Move the stop to entry once price is this many R in profit."""

    trailing_trigger_r: float = Field(default=1.5, ge=0.1, le=10.0)
    """Start trailing once price is this many R in profit."""

    trailing_atr_multiplier: float = Field(default=2.0, ge=0.3, le=6.0)
    max_bars_in_trade: int = Field(default=200, ge=10, le=5_000)
    """Time stop, in entry-timeframe bars. A setup that has not worked in this
    many bars has usually stopped being the setup that was entered."""

    @field_validator("take_profit_fractions")
    @classmethod
    def _fractions_sum_to_one(cls, v: list[float]) -> list[float]:
        if not v:
            raise ValueError("take_profit_fractions must not be empty")
        total = sum(v)
        if abs(total - 1.0) > 1e-6:
            raise ValueError(f"take_profit_fractions must sum to 1.0 (got {total})")
        if any(f <= 0 for f in v):
            raise ValueError("take_profit_fractions must all be positive")
        return v

    @model_validator(mode="after")
    def _ladder_shapes_match(self) -> RiskSettings:
        if len(self.take_profit_r_multiples) != len(self.take_profit_fractions):
            raise ValueError(
                "take_profit_r_multiples and take_profit_fractions must have equal length"
            )
        if sorted(self.take_profit_r_multiples) != self.take_profit_r_multiples:
            raise ValueError("take_profit_r_multiples must be in ascending order")
        if self.take_profit_r_multiples[-1] < self.min_reward_risk:
            raise ValueError(
                "the final take-profit R multiple must be >= min_reward_risk "
                f"({self.take_profit_r_multiples[-1]} < {self.min_reward_risk})"
            )
        if self.trailing_trigger_r < self.breakeven_trigger_r:
            raise ValueError("trailing_trigger_r must be >= breakeven_trigger_r")
        return self


class StrategySettings(BaseSettings):
    """Indicator periods, confluence thresholds and market filters."""

    model_config = SettingsConfigDict(env_prefix="STRATEGY_", extra="ignore")

    symbol: str = "BTCUSDT"

    # --- Timeframes ------------------------------------------------------
    htf_trend: Timeframe = Timeframe.H4
    """Primary trend timeframe."""
    mtf_trend: Timeframe = Timeframe.H1
    """Confirmation timeframe."""
    entry_tf: Timeframe = Timeframe.M15
    """Execution timeframe (set to 5m for more frequent, noisier entries)."""

    # --- Indicator periods ----------------------------------------------
    ema_fast: int = Field(default=50, ge=5, le=200)
    ema_slow: int = Field(default=200, ge=20, le=500)
    rsi_period: int = Field(default=14, ge=2, le=100)
    macd_fast: int = Field(default=12, ge=2, le=100)
    macd_slow: int = Field(default=26, ge=3, le=200)
    macd_signal: int = Field(default=9, ge=2, le=100)
    atr_period: int = Field(default=14, ge=2, le=100)
    adx_period: int = Field(default=14, ge=2, le=100)
    bb_period: int = Field(default=20, ge=5, le=100)
    bb_std: float = Field(default=2.0, ge=0.5, le=5.0)
    volume_ma_period: int = Field(default=20, ge=5, le=200)
    swing_lookback: int = Field(default=5, ge=2, le=50)
    """Bars either side of a pivot required to confirm a swing high/low."""
    structure_lookback: int = Field(default=120, ge=20, le=1_000)
    """How far back to scan for support/resistance levels."""

    # --- Confluence ------------------------------------------------------
    min_conditions: int = Field(default=5, ge=3, le=12)
    """Independent conditions that must align before any entry. Spec floor is 5."""

    # --- Entry condition thresholds --------------------------------------
    rsi_long_min: float = Field(default=45.0, ge=0.0, le=100.0)
    rsi_long_max: float = Field(default=68.0, ge=0.0, le=100.0)
    rsi_short_min: float = Field(default=32.0, ge=0.0, le=100.0)
    rsi_short_max: float = Field(default=55.0, ge=0.0, le=100.0)
    volume_surge_ratio: float = Field(default=1.2, ge=0.5, le=5.0)
    """Entry-bar volume must exceed this multiple of its moving average."""
    pullback_atr_max: float = Field(default=2.0, ge=0.2, le=10.0)
    """Reject entries extended more than this many ATRs from the fast EMA:
    chasing a vertical move is where risk:reward quietly disappears."""
    sr_proximity_atr: float = Field(default=1.0, ge=0.1, le=5.0)
    """How close (in ATR) price must be to a support/resistance level to count."""

    # --- Market filters --------------------------------------------------
    min_adx: float = Field(default=20.0, ge=0.0, le=60.0)
    """Trend-strength floor. Below this the market is treated as sideways."""
    min_volume_ratio: float = Field(default=0.7, ge=0.1, le=3.0)
    """Skip bars whose volume is below this multiple of the average (dead tape)."""
    max_atr_pct: float = Field(default=0.05, gt=0.0, le=0.5)
    """Volatility ceiling: skip when ATR exceeds this fraction of price."""
    min_atr_pct: float = Field(default=0.0015, ge=0.0, le=0.1)
    """Volatility floor: too quiet means stops sit inside the noise band."""
    atr_spike_ratio: float = Field(default=2.5, ge=1.1, le=10.0)
    """Skip when current ATR is this multiple of its own average (shock move)."""
    max_spread_pct: float = Field(default=0.0006, gt=0.0, le=0.05)
    """Reject entries when the top-of-book spread is wider than this."""

    # --- Session / news filters -----------------------------------------
    avoid_low_liquidity_hours: bool = True
    low_liquidity_hours_utc: list[int] = Field(default=[22, 23, 0, 1, 2])
    """UTC hours to avoid. Weekend-night crypto tape is thin and gappy."""
    news_blackout_minutes_before: int = Field(default=30, ge=0, le=240)
    news_blackout_minutes_after: int = Field(default=15, ge=0, le=240)
    news_times_utc: list[str] = Field(default_factory=list)
    """ISO-8601 UTC timestamps of scheduled high-impact events (CPI, FOMC, NFP)."""

    # --- Optional indicators ---------------------------------------------
    use_vwap: bool = True
    use_bollinger: bool = True
    allow_shorts: bool = False
    """Spot accounts cannot short. Enable only on margin/futures deployments."""

    @model_validator(mode="after")
    def _sane_periods(self) -> StrategySettings:
        if self.ema_fast >= self.ema_slow:
            raise ValueError("ema_fast must be shorter than ema_slow")
        if self.macd_fast >= self.macd_slow:
            raise ValueError("macd_fast must be shorter than macd_slow")
        if self.rsi_long_min >= self.rsi_long_max:
            raise ValueError("rsi_long_min must be below rsi_long_max")
        if self.rsi_short_min >= self.rsi_short_max:
            raise ValueError("rsi_short_min must be below rsi_short_max")
        if self.min_atr_pct >= self.max_atr_pct:
            raise ValueError("min_atr_pct must be below max_atr_pct")
        return self

    @property
    def warmup_bars(self) -> int:
        """Bars of history required before any indicator output is trustworthy."""
        return max(self.ema_slow, self.structure_lookback) + 50


class TelegramSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="TELEGRAM_", extra="ignore")

    enabled: bool = False
    bot_token: SecretStr = SecretStr("")
    chat_id: str = ""
    notify_trade_open: bool = True
    notify_trade_close: bool = True
    notify_errors: bool = True
    notify_daily_summary: bool = True
    daily_summary_hour_utc: int = Field(default=0, ge=0, le=23)

    @property
    def is_configured(self) -> bool:
        return self.enabled and bool(self.bot_token.get_secret_value()) and bool(self.chat_id)


class DashboardSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="DASHBOARD_", extra="ignore")

    enabled: bool = True
    host: str = "127.0.0.1"
    """Bind to loopback by default. Put a TLS reverse proxy in front before
    exposing this; the dashboard has no authentication of its own."""
    port: int = Field(default=8000, ge=1, le=65_535)
    refresh_seconds: int = Field(default=10, ge=2, le=300)


class ExecutionSettings(BaseSettings):
    """Order routing, fees and slippage assumptions."""

    model_config = SettingsConfigDict(env_prefix="EXEC_", extra="ignore")

    taker_fee: float = Field(default=0.001, ge=0.0, le=0.01)
    maker_fee: float = Field(default=0.001, ge=0.0, le=0.01)
    slippage_bps: float = Field(default=2.0, ge=0.0, le=100.0)
    """Modelled slippage in basis points, applied to backtest and paper fills."""
    use_exchange_stop_orders: bool = True
    """Place a real STOP_LOSS_LIMIT on the exchange as well as tracking the stop
    locally, so a bot outage cannot leave a position unprotected."""
    stop_limit_offset_bps: float = Field(default=15.0, ge=0.0, le=500.0)
    """How far below the stop trigger the protective limit price sits."""
    order_timeout_seconds: float = Field(default=15.0, ge=1.0, le=120.0)
    max_order_retries: int = Field(default=3, ge=0, le=10)


class Settings(BaseSettings):
    """Root configuration object."""

    model_config = SettingsConfigDict(
        env_file=os.environ.get("BTCBOT_ENV_FILE", ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    mode: TradingMode = TradingMode.PAPER
    """Default to paper. Live trading must be an explicit, deliberate choice."""

    log_level: str = "INFO"
    log_json: bool = False
    log_dir: Path = Path("logs")
    data_dir: Path = Path("data")

    db_url: str = "sqlite+aiosqlite:///data/btcbot.db"

    paper_starting_balance: float = Field(default=10_000.0, gt=0)

    binance: BinanceSettings = Field(default_factory=BinanceSettings)
    risk: RiskSettings = Field(default_factory=RiskSettings)
    strategy: StrategySettings = Field(default_factory=StrategySettings)
    telegram: TelegramSettings = Field(default_factory=TelegramSettings)
    dashboard: DashboardSettings = Field(default_factory=DashboardSettings)
    execution: ExecutionSettings = Field(default_factory=ExecutionSettings)

    @field_validator("log_level")
    @classmethod
    def _valid_log_level(cls, v: str) -> str:
        allowed = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
        upper = v.upper()
        if upper not in allowed:
            raise ValueError(f"log_level must be one of {sorted(allowed)}")
        return upper

    @model_validator(mode="after")
    def _live_mode_requires_keys(self) -> Settings:
        """Refuse to boot in live mode without credentials.

        This is the single most important guard in the config: it makes it
        impossible to *think* you are live-trading while silently running blind.
        """
        if self.mode is TradingMode.LIVE and not self.binance.has_credentials:
            raise ValueError(
                "mode=live requires BINANCE_API_KEY and BINANCE_API_SECRET to be set"
            )
        return self

    def ensure_directories(self) -> None:
        """Create the runtime directories the bot writes into."""
        self.log_dir.mkdir(parents=True, exist_ok=True)
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def describe(self) -> str:
        """Human-readable startup banner. Deliberately prints no secrets."""
        return (
            f"mode={self.mode.value} symbol={self.strategy.symbol} "
            f"testnet={self.binance.testnet} "
            f"tf={self.strategy.htf_trend}/{self.strategy.mtf_trend}/{self.strategy.entry_tf} "
            f"risk={self.risk.risk_per_trade_pct:.2%}/trade "
            f"daily_stop={self.risk.max_daily_loss_pct:.2%} "
            f"min_conditions={self.strategy.min_conditions} "
            f"shorts={'on' if self.strategy.allow_shorts else 'off'}"
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Process-wide settings singleton (cached so .env is parsed only once)."""
    return Settings()


def reset_settings_cache() -> None:
    """Clear the singleton. Used by tests that patch the environment."""
    get_settings.cache_clear()

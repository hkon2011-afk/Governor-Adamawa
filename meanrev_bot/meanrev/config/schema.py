"""Typed configuration schema for the mean-reversion bot.

Every tunable lives here. Nothing in the strategy, risk or execution layers is
allowed to hard-code a threshold: if it can change behaviour, it is a field on
one of these dataclasses.

Validation is deliberately strict and *fails closed*. Several invariants are
not merely sanity checks but safety rules that the rest of the system relies
on (no martingale, live mode must be explicit, every position has a stop).
"""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Iterable, Mapping, Sequence


class ConfigError(ValueError):
    """Raised when a configuration is structurally invalid or unsafe."""

    def __init__(self, problems: Sequence[str]) -> None:
        self.problems = list(problems)
        joined = "\n  - ".join(self.problems)
        super().__init__(f"invalid configuration:\n  - {joined}")


class Mode(str, Enum):
    """Execution mode. The default everywhere is PAPER."""

    BACKTEST = "backtest"
    PAPER = "paper"
    LIVE = "live"


class Regime(str, Enum):
    """Market regime classification (see strategy.regime)."""

    UNKNOWN = "UNKNOWN"  # insufficient data - treated as not tradeable
    RANGE = "RANGE"
    WEAK_TREND = "WEAK_TREND"
    STRONG_BULL = "STRONG_BULL"
    STRONG_BEAR = "STRONG_BEAR"
    HIGH_VOLATILITY = "HIGH_VOLATILITY"
    NEWS_RISK = "NEWS_RISK"


class Side(str, Enum):
    LONG = "long"
    SHORT = "short"

    @property
    def sign(self) -> int:
        return 1 if self is Side.LONG else -1

    @property
    def opposite(self) -> "Side":
        return Side.SHORT if self is Side.LONG else Side.LONG


# --------------------------------------------------------------------------
# Section configs
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class ExchangeConfig:
    """Exchange connectivity. Credentials are read from env vars, never here."""

    id: str = "binance"
    market_type: str = "spot"  # spot | swap
    testnet: bool = True
    api_key_env: str = "EXCHANGE_API_KEY"
    api_secret_env: str = "EXCHANGE_API_SECRET"
    api_password_env: str = "EXCHANGE_API_PASSWORD"
    quote_currency: str = "USDT"
    recv_window_ms: int = 5_000
    max_clock_skew_ms: int = 2_000
    request_timeout_ms: int = 15_000
    max_retries: int = 4
    retry_backoff_s: float = 2.0
    rate_limit: bool = True

    def problems(self) -> list[str]:
        out: list[str] = []
        if not self.id:
            out.append("exchange.id must not be empty")
        if self.market_type not in ("spot", "swap", "future"):
            out.append("exchange.market_type must be one of spot|swap|future")
        if self.max_clock_skew_ms <= 0:
            out.append("exchange.max_clock_skew_ms must be > 0")
        if self.max_retries < 0:
            out.append("exchange.max_retries must be >= 0")
        return out


@dataclass(frozen=True)
class UniverseConfig:
    """Symbol universe and the liquidity screen applied to it.

    `symbols` is a *candidate* list, not a mandate: each candidate must pass the
    screen below before the strategy is allowed to trade it.
    """

    symbols: tuple[str, ...] = ("BTC/USDT", "ETH/USDT", "SOL/USDT", "BNB/USDT")
    max_active_symbols: int = 3
    min_quote_volume_24h: float = 50_000_000.0
    max_spread_bps: float = 5.0
    min_book_depth_quote: float = 100_000.0
    min_atr_pct: float = 0.15   # too quiet -> range profit < costs
    max_atr_pct: float = 3.0    # too wild -> stops are meaningless
    max_expected_slippage_bps: float = 8.0
    rank_by: str = "liquidity_score"  # liquidity_score | volume | spread
    rescreen_minutes: int = 60

    def problems(self) -> list[str]:
        out: list[str] = []
        if not self.symbols:
            out.append("universe.symbols must not be empty")
        if self.max_active_symbols < 1:
            out.append("universe.max_active_symbols must be >= 1")
        if self.min_atr_pct >= self.max_atr_pct:
            out.append("universe.min_atr_pct must be < max_atr_pct")
        if self.max_spread_bps <= 0:
            out.append("universe.max_spread_bps must be > 0")
        if self.rank_by not in ("liquidity_score", "volume", "spread"):
            out.append("universe.rank_by must be liquidity_score|volume|spread")
        return out


@dataclass(frozen=True)
class TimeframeConfig:
    """Multi-timeframe architecture: execution / confirmation / trend."""

    execution: str = "15m"
    confirmation: str = "1h"
    trend: str = "4h"

    def problems(self) -> list[str]:
        from meanrev.data.timeframes import timeframe_to_seconds  # local import

        out: list[str] = []
        try:
            e = timeframe_to_seconds(self.execution)
            c = timeframe_to_seconds(self.confirmation)
            t = timeframe_to_seconds(self.trend)
        except ValueError as exc:
            return [f"timeframes: {exc}"]
        if not (e < c < t):
            out.append("timeframes must satisfy execution < confirmation < trend")
        if c % e or t % c:
            out.append("higher timeframes must be integer multiples of lower ones")
        return out


@dataclass(frozen=True)
class IndicatorConfig:
    bb_period: int = 20
    bb_std: float = 2.0
    rsi_period: int = 14
    atr_period: int = 14
    adx_period: int = 14
    zscore_period: int = 20
    ema_fast_period: int = 50
    ema_trend_period: int = 200
    bbw_percentile_lookback: int = 250
    vwap_period: int = 96          # ~1 day of 15m bars
    swing_lookback: int = 20
    roc_period: int = 12
    atr_baseline_period: int = 100  # slow ATR used for spike detection

    def problems(self) -> list[str]:
        out: list[str] = []
        for name in (
            "bb_period", "rsi_period", "atr_period", "adx_period", "zscore_period",
            "ema_fast_period", "ema_trend_period", "bbw_percentile_lookback",
            "vwap_period", "swing_lookback", "roc_period", "atr_baseline_period",
        ):
            if getattr(self, name) < 2:
                out.append(f"indicators.{name} must be >= 2")
        if self.bb_std <= 0:
            out.append("indicators.bb_std must be > 0")
        if self.ema_fast_period >= self.ema_trend_period:
            out.append("indicators.ema_fast_period must be < ema_trend_period")
        return out

    @property
    def warmup_bars(self) -> int:
        """Bars of history required before any signal may be emitted."""
        return int(
            max(
                self.bb_period,
                self.rsi_period * 3,
                self.atr_period * 3,
                self.adx_period * 4,
                self.zscore_period,
                self.ema_trend_period,
                self.bbw_percentile_lookback,
                self.vwap_period,
                self.atr_baseline_period,
            )
            + 10
        )


@dataclass(frozen=True)
class RegimeConfig:
    """Thresholds for the market-regime classifier."""

    adx_range_max: float = 20.0        # below -> no meaningful trend
    adx_trend_min: float = 28.0        # above -> trend strong enough to veto
    ema_slope_lookback: int = 20
    ema_slope_strong_pct: float = 0.35  # % change of EMA200 over lookback
    ema_distance_strong_atr: float = 3.0  # |price-EMA200| in ATR units
    bbw_percentile_high: float = 0.90   # band-width percentile -> volatility regime
    bbw_percentile_squeeze: float = 0.05
    atr_expansion_ratio: float = 2.0    # fast ATR / baseline ATR
    abnormal_move_pct: float = 4.0      # move over abnormal_move_bars
    abnormal_move_bars: int = 4
    require_htf_alignment: bool = True

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.adx_range_max >= self.adx_trend_min:
            out.append("regime.adx_range_max must be < adx_trend_min")
        if not 0 < self.bbw_percentile_high <= 1:
            out.append("regime.bbw_percentile_high must be in (0, 1]")
        if not 0 <= self.bbw_percentile_squeeze < self.bbw_percentile_high:
            out.append("regime.bbw_percentile_squeeze must be in [0, bbw_percentile_high)")
        if self.atr_expansion_ratio <= 1:
            out.append("regime.atr_expansion_ratio must be > 1")
        if self.abnormal_move_bars < 1:
            out.append("regime.abnormal_move_bars must be >= 1")
        return out


@dataclass(frozen=True)
class EntryConfig:
    """Entry gate. Every condition here must agree before a trade is considered."""

    rsi_oversold: float = 30.0
    rsi_overbought: float = 70.0
    zscore_long: float = -2.0     # price must be at least this far below mean
    zscore_short: float = 2.0
    band_penetration_atr: float = 0.0  # how far past the band counts as a touch
    require_band_touch: bool = True
    confirmation: str = "close_back_inside"  # none|candle|rsi_turn|close_back_inside|strict
    max_bars_since_touch: int = 3
    # Mean reversion is structurally a high-win-rate, low-R:R strategy: the
    # target (the mean) is nearer than the stop (beyond the range boundary),
    # and confirmation moves the entry closer to the mean still. A naive
    # "R:R >= 1.5" rule would reject essentially every valid setup, so the
    # binding economic constraint is the *breakeven win rate* implied by the
    # geometry after costs - the win rate this trade must achieve merely to
    # break even. Anything above ~70% is not a realistic edge.
    min_reward_risk: float = 0.5
    max_breakeven_win_rate: float = 0.70
    min_net_edge_bps: float = 15.0  # expected net move must clear costs by this
    cooldown_bars_after_exit: int = 4
    allow_shorts: bool = True
    max_entries_per_symbol_per_day: int = 4

    _CONFIRMATIONS = ("none", "candle", "rsi_turn", "close_back_inside", "strict")

    def problems(self) -> list[str]:
        out: list[str] = []
        if not 0 < self.rsi_oversold < self.rsi_overbought < 100:
            out.append("entry: require 0 < rsi_oversold < rsi_overbought < 100")
        if self.zscore_long >= 0:
            out.append("entry.zscore_long must be negative")
        if self.zscore_short <= 0:
            out.append("entry.zscore_short must be positive")
        if self.confirmation not in self._CONFIRMATIONS:
            out.append(f"entry.confirmation must be one of {self._CONFIRMATIONS}")
        if self.min_reward_risk <= 0:
            out.append("entry.min_reward_risk must be > 0")
        if not 0 < self.max_breakeven_win_rate < 1:
            out.append("entry.max_breakeven_win_rate must be in (0, 1)")
        if self.max_breakeven_win_rate > 0.85:
            out.append(
                "entry.max_breakeven_win_rate > 0.85 accepts trades that need an "
                "implausible hit rate merely to break even"
            )
        if self.max_bars_since_touch < 0:
            out.append("entry.max_bars_since_touch must be >= 0")
        if self.cooldown_bars_after_exit < 0:
            out.append("entry.cooldown_bars_after_exit must be >= 0")
        return out


@dataclass(frozen=True)
class ExitConfig:
    """Exit logic. `stop_mode` may never be disabled - a stop is mandatory."""

    take_profit_mode: str = "conservative"  # bb_mid|rolling_mean|vwap|atr|conservative
    tp_atr_mult: float = 1.5
    tp_shrink_atr: float = 0.1   # pull target slightly inside the mean
    stop_mode: str = "widest"    # atr|band|swing|widest (widest = most conservative)
    stop_atr_mult: float = 1.5
    stop_band_buffer_atr: float = 0.5
    stop_swing_buffer_atr: float = 0.25
    max_stop_atr: float = 4.0    # hard cap on stop distance
    time_stop_bars: int = 48     # thesis has an expiry
    exit_on_regime_invalid: bool = True
    exit_on_opposite_band: bool = True
    breakeven_at_r: float = 0.0  # 0 disables
    trail_atr_mult: float = 0.0  # 0 disables

    _TP_MODES = ("bb_mid", "rolling_mean", "vwap", "atr", "conservative")
    _STOP_MODES = ("atr", "band", "swing", "widest")

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.take_profit_mode not in self._TP_MODES:
            out.append(f"exit.take_profit_mode must be one of {self._TP_MODES}")
        if self.stop_mode not in self._STOP_MODES:
            out.append(f"exit.stop_mode must be one of {self._STOP_MODES}")
        if self.stop_atr_mult <= 0:
            out.append("exit.stop_atr_mult must be > 0 (a stop is mandatory)")
        if self.max_stop_atr < self.stop_atr_mult:
            out.append("exit.max_stop_atr must be >= stop_atr_mult")
        if self.time_stop_bars < 1:
            out.append("exit.time_stop_bars must be >= 1")
        if self.breakeven_at_r < 0 or self.trail_atr_mult < 0:
            out.append("exit.breakeven_at_r and trail_atr_mult must be >= 0")
        return out


@dataclass(frozen=True)
class RiskConfig:
    """Capital preservation limits. These are the hard boundaries of the system."""

    risk_per_trade_pct: float = 0.25
    max_risk_per_trade_pct: float = 1.0     # absolute ceiling, validated
    max_position_pct: float = 5.0           # notional cap per position
    max_exposure_per_asset_pct: float = 5.0
    max_portfolio_exposure_pct: float = 10.0
    max_concurrent_positions: int = 3
    max_daily_loss_pct: float = 2.0
    max_weekly_loss_pct: float = 5.0
    max_drawdown_pct: float = 10.0
    max_consecutive_losses: int = 4
    max_trades_per_day: int = 12
    cooldown_minutes_after_loss: int = 30
    cooldown_minutes_after_streak: int = 240
    reduced_risk_multiplier: float = 0.5    # applied in YELLOW state
    reduce_risk_at_drawdown_pct: float = 5.0
    min_equity_stop: float = 0.0            # absolute equity floor; 0 disables

    def problems(self) -> list[str]:
        out: list[str] = []
        if not 0 < self.risk_per_trade_pct <= self.max_risk_per_trade_pct:
            out.append("risk.risk_per_trade_pct must be in (0, max_risk_per_trade_pct]")
        if self.max_risk_per_trade_pct > 2.0:
            out.append("risk.max_risk_per_trade_pct > 2% is not permitted by this system")
        if self.max_position_pct <= 0 or self.max_portfolio_exposure_pct <= 0:
            out.append("risk exposure caps must be > 0")
        if self.max_position_pct > self.max_portfolio_exposure_pct:
            out.append("risk.max_position_pct must be <= max_portfolio_exposure_pct")
        if self.max_concurrent_positions < 1:
            out.append("risk.max_concurrent_positions must be >= 1")
        if not 0 < self.max_daily_loss_pct <= self.max_weekly_loss_pct:
            out.append("risk: require 0 < max_daily_loss_pct <= max_weekly_loss_pct")
        if not 0 < self.max_weekly_loss_pct <= self.max_drawdown_pct:
            out.append("risk: require max_weekly_loss_pct <= max_drawdown_pct")
        if self.max_consecutive_losses < 1:
            out.append("risk.max_consecutive_losses must be >= 1")
        if self.max_trades_per_day < 1:
            out.append("risk.max_trades_per_day must be >= 1")
        if not 0 < self.reduced_risk_multiplier <= 1:
            out.append("risk.reduced_risk_multiplier must be in (0, 1]")
        return out


@dataclass(frozen=True)
class GridConfig:
    """Strictly bounded scale-in. Not a grid in the martingale sense.

    `size_scale` <= 1.0 is enforced: additional entries may never be larger than
    the first. Total risk across all legs is capped by `max_total_risk_mult`.
    """

    enabled: bool = False
    max_entries: int = 2
    spacing_atr: float = 1.0
    size_scale: float = 0.5
    max_total_risk_mult: float = 1.5  # x risk_per_trade_pct across all legs
    shared_stop: bool = True

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.max_entries < 1:
            out.append("grid.max_entries must be >= 1")
        if self.max_entries > 4:
            out.append("grid.max_entries > 4 is not permitted (unbounded averaging)")
        if self.size_scale > 1.0:
            out.append("grid.size_scale > 1.0 is martingale and is forbidden")
        if self.size_scale <= 0:
            out.append("grid.size_scale must be > 0")
        if self.spacing_atr <= 0:
            out.append("grid.spacing_atr must be > 0")
        if self.max_total_risk_mult > 2.0:
            out.append("grid.max_total_risk_mult > 2.0 is not permitted")
        return out


@dataclass(frozen=True)
class CostConfig:
    """Fee / spread / slippage assumptions. Backtests must not be optimistic."""

    taker_fee_bps: float = 5.0
    maker_fee_bps: float = 2.0
    spread_bps: float = 2.0
    slippage_bps: float = 2.0            # fixed component
    slippage_spread_mult: float = 0.5    # extra half-spread on top
    stop_slippage_bps: float = 6.0       # stops fill worse than limits
    entry_order_type: str = "limit"      # limit|market
    exit_order_type: str = "limit"
    stop_order_type: str = "stop_market"
    latency_ms: int = 250
    partial_fill_prob: float = 0.0       # backtest stress knob
    reject_prob: float = 0.0

    def problems(self) -> list[str]:
        out: list[str] = []
        for name in ("taker_fee_bps", "maker_fee_bps", "spread_bps", "slippage_bps",
                     "stop_slippage_bps"):
            if getattr(self, name) < 0:
                out.append(f"costs.{name} must be >= 0")
        if self.entry_order_type not in ("limit", "market"):
            out.append("costs.entry_order_type must be limit|market")
        if self.exit_order_type not in ("limit", "market"):
            out.append("costs.exit_order_type must be limit|market")
        if not 0 <= self.partial_fill_prob <= 1 or not 0 <= self.reject_prob <= 1:
            out.append("costs.partial_fill_prob/reject_prob must be in [0, 1]")
        return out

    @property
    def round_trip_cost_bps(self) -> float:
        """Conservative all-in round-trip cost estimate in basis points."""
        return (
            2 * self.taker_fee_bps
            + self.spread_bps
            + 2 * (self.slippage_bps + self.slippage_spread_mult * self.spread_bps)
        )


@dataclass(frozen=True)
class NewsConfig:
    """Economic-event blackout. Fails closed when data is unavailable."""

    enabled: bool = True
    blackout_before_minutes: int = 30
    blackout_after_minutes: int = 30
    providers: tuple[str, ...] = ("static_calendar",)
    calendar_path: str = "config/economic_calendar.json"
    fail_safe: bool = True          # provider down -> block new entries
    max_staleness_minutes: int = 180
    min_impact: str = "high"        # low|medium|high
    close_positions_before_event: bool = False

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.blackout_before_minutes < 0 or self.blackout_after_minutes < 0:
            out.append("news blackout windows must be >= 0")
        if self.min_impact not in ("low", "medium", "high"):
            out.append("news.min_impact must be low|medium|high")
        if self.enabled and not self.providers:
            out.append("news.providers must not be empty when news filter is enabled")
        return out


@dataclass(frozen=True)
class CircuitBreakerConfig:
    """Emergency volatility / microstructure filter."""

    enabled: bool = True
    atr_spike_ratio: float = 2.0
    bbw_spike_ratio: float = 2.5
    move_pct_threshold: float = 3.0
    move_lookback_bars: int = 4
    max_spread_bps: float = 15.0
    min_book_depth_quote: float = 50_000.0
    max_data_staleness_seconds: int = 180
    cooldown_minutes: int = 60
    flatten_positions: bool = False  # default: keep stops, do not panic-close

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.atr_spike_ratio <= 1 or self.bbw_spike_ratio <= 1:
            out.append("circuit_breaker spike ratios must be > 1")
        if self.move_lookback_bars < 1:
            out.append("circuit_breaker.move_lookback_bars must be >= 1")
        if self.cooldown_minutes < 0:
            out.append("circuit_breaker.cooldown_minutes must be >= 0")
        return out


@dataclass(frozen=True)
class BacktestConfig:
    initial_equity: float = 10_000.0
    start: str | None = None
    end: str | None = None
    data_dir: str = "data"
    warmup_bars: int | None = None   # None -> derived from indicator config
    bars_per_year: int | None = None  # None -> derived from execution timeframe
    seed: int = 7

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.initial_equity <= 0:
            out.append("backtest.initial_equity must be > 0")
        if self.warmup_bars is not None and self.warmup_bars < 0:
            out.append("backtest.warmup_bars must be >= 0")
        return out


@dataclass(frozen=True)
class ValidationConfig:
    """Deployment-gate thresholds (see docs/DESIGN.md section 'Deployment gate')."""

    min_trades: int = 100
    min_profit_factor: float = 1.25
    min_expectancy_r: float = 0.05
    max_drawdown_pct: float = 15.0
    min_sharpe: float = 0.7
    min_oos_share_of_is: float = 0.5   # OOS expectancy vs in-sample
    max_ruin_probability: float = 0.02
    mc_drawdown_percentile: float = 0.95
    mc_max_drawdown_pct: float = 25.0
    min_profitable_regimes: float = 0.6

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.min_trades < 30:
            out.append("validation.min_trades < 30 is statistically meaningless")
        if self.min_profit_factor <= 1.0:
            out.append("validation.min_profit_factor must be > 1.0")
        if not 0 < self.mc_drawdown_percentile < 1:
            out.append("validation.mc_drawdown_percentile must be in (0, 1)")
        return out


@dataclass(frozen=True)
class DatabaseConfig:
    url: str = "sqlite:///data/meanrev.db"
    echo: bool = False

    def problems(self) -> list[str]:
        return [] if self.url else ["database.url must not be empty"]


@dataclass(frozen=True)
class DashboardConfig:
    enabled: bool = True
    host: str = "127.0.0.1"
    port: int = 8787
    refresh_seconds: int = 5

    def problems(self) -> list[str]:
        return [] if 0 < self.port < 65536 else ["dashboard.port must be in (0, 65536)"]


@dataclass(frozen=True)
class LoggingConfig:
    level: str = "INFO"
    directory: str = "logs"
    json_lines: bool = True
    redact_patterns: tuple[str, ...] = ("api_key", "apiKey", "secret", "password", "token")

    def problems(self) -> list[str]:
        if self.level.upper() not in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
            return ["logging.level is not a valid level name"]
        return []


@dataclass(frozen=True)
class LiveConfig:
    """Live/paper loop behaviour."""

    poll_seconds: int = 20
    reconcile_seconds: int = 60
    max_data_staleness_seconds: int = 180
    place_exchange_stops: bool = True
    confirm_live: bool = False      # must be True *and* mode==live to trade real money
    max_live_equity: float = 0.0    # 0 = unlimited; set a cap during rollout
    heartbeat_seconds: int = 30

    def problems(self) -> list[str]:
        out: list[str] = []
        if self.poll_seconds < 1:
            out.append("live.poll_seconds must be >= 1")
        if self.reconcile_seconds < 1:
            out.append("live.reconcile_seconds must be >= 1")
        return out


# --------------------------------------------------------------------------
# Root config
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Config:
    """Root configuration object."""

    mode: Mode = Mode.PAPER
    exchange: ExchangeConfig = field(default_factory=ExchangeConfig)
    universe: UniverseConfig = field(default_factory=UniverseConfig)
    timeframes: TimeframeConfig = field(default_factory=TimeframeConfig)
    indicators: IndicatorConfig = field(default_factory=IndicatorConfig)
    regime: RegimeConfig = field(default_factory=RegimeConfig)
    entry: EntryConfig = field(default_factory=EntryConfig)
    exit: ExitConfig = field(default_factory=ExitConfig)
    risk: RiskConfig = field(default_factory=RiskConfig)
    grid: GridConfig = field(default_factory=GridConfig)
    costs: CostConfig = field(default_factory=CostConfig)
    news: NewsConfig = field(default_factory=NewsConfig)
    circuit_breaker: CircuitBreakerConfig = field(default_factory=CircuitBreakerConfig)
    backtest: BacktestConfig = field(default_factory=BacktestConfig)
    validation: ValidationConfig = field(default_factory=ValidationConfig)
    database: DatabaseConfig = field(default_factory=DatabaseConfig)
    dashboard: DashboardConfig = field(default_factory=DashboardConfig)
    logging: LoggingConfig = field(default_factory=LoggingConfig)
    live: LiveConfig = field(default_factory=LiveConfig)

    # -- validation --------------------------------------------------------
    def problems(self) -> list[str]:
        out: list[str] = []
        for name in (
            "exchange", "universe", "timeframes", "indicators", "regime", "entry",
            "exit", "risk", "grid", "costs", "news", "circuit_breaker", "backtest",
            "validation", "database", "dashboard", "logging", "live",
        ):
            out.extend(getattr(self, name).problems())

        # Cross-section invariants -----------------------------------------
        if self.grid.enabled:
            total = self.risk.risk_per_trade_pct * self.grid.max_total_risk_mult
            if total > self.risk.max_risk_per_trade_pct:
                out.append(
                    "grid: risk_per_trade_pct * grid.max_total_risk_mult exceeds "
                    "risk.max_risk_per_trade_pct"
                )
        if self.mode is Mode.LIVE and not self.live.confirm_live:
            out.append(
                "mode=live requires live.confirm_live=true (explicit opt-in to real orders)"
            )
        # An entry whose expected move cannot clear costs is structurally negative-EV.
        if self.entry.min_net_edge_bps < self.costs.round_trip_cost_bps * 0.25:
            out.append(
                "entry.min_net_edge_bps is small relative to costs.round_trip_cost_bps; "
                "the strategy would take structurally negative-expectancy trades"
            )
        if self.exit.time_stop_bars < self.indicators.bb_period // 4:
            out.append("exit.time_stop_bars is too short relative to indicators.bb_period")
        return out

    def validate(self) -> "Config":
        problems = self.problems()
        if problems:
            raise ConfigError(problems)
        return self

    @property
    def is_live(self) -> bool:
        return self.mode is Mode.LIVE and self.live.confirm_live

    @property
    def warmup_bars(self) -> int:
        """Execution-timeframe bars required before the first signal.

        The binding constraint is the *trend* timeframe: a 200-period EMA on 4h
        candles needs 200 * 16 = 3200 fifteen-minute bars before it exists. A
        backtest that ignores this silently trades on a half-formed filter.
        """
        if self.backtest.warmup_bars is not None:
            return self.backtest.warmup_bars
        from meanrev.data.timeframes import ratio  # local import avoids a cycle

        multiple = ratio(self.timeframes.trend, self.timeframes.execution)
        return int(self.indicators.warmup_bars * multiple)

    # -- (de)serialisation -------------------------------------------------
    def to_dict(self) -> dict[str, Any]:
        def _conv(value: Any) -> Any:
            if isinstance(value, Enum):
                return value.value
            if dataclasses.is_dataclass(value):
                return {k: _conv(v) for k, v in dataclasses.asdict(value).items()}
            if isinstance(value, tuple):
                return list(value)
            return value

        return {f.name: _conv(getattr(self, f.name)) for f in dataclasses.fields(self)}

    def replace(self, **overrides: Any) -> "Config":
        """Return a copy with dotted-path overrides applied.

        >>> cfg.replace(**{"indicators.bb_period": 30, "risk.risk_per_trade_pct": 0.5})
        """
        data = self.to_dict()
        for dotted, value in overrides.items():
            node: Any = data
            parts = dotted.split(".")
            for part in parts[:-1]:
                if part not in node:
                    raise ConfigError([f"unknown config section '{part}' in '{dotted}'"])
                node = node[part]
            leaf = parts[-1]
            if isinstance(node, Mapping) and leaf not in node:
                raise ConfigError([f"unknown config key '{dotted}'"])
            node[leaf] = value
        return config_from_dict(data)


_SECTION_TYPES: dict[str, type] = {
    "exchange": ExchangeConfig,
    "universe": UniverseConfig,
    "timeframes": TimeframeConfig,
    "indicators": IndicatorConfig,
    "regime": RegimeConfig,
    "entry": EntryConfig,
    "exit": ExitConfig,
    "risk": RiskConfig,
    "grid": GridConfig,
    "costs": CostConfig,
    "news": NewsConfig,
    "circuit_breaker": CircuitBreakerConfig,
    "backtest": BacktestConfig,
    "validation": ValidationConfig,
    "database": DatabaseConfig,
    "dashboard": DashboardConfig,
    "logging": LoggingConfig,
    "live": LiveConfig,
}


def _build_section(name: str, cls: type, raw: Any) -> Any:
    if raw is None:
        return cls()
    if not isinstance(raw, Mapping):
        raise ConfigError([f"section '{name}' must be a mapping, got {type(raw).__name__}"])
    known = {f.name: f for f in dataclasses.fields(cls)}
    unknown = sorted(set(raw) - set(known))
    if unknown:
        raise ConfigError([f"unknown key(s) in '{name}': {', '.join(unknown)}"])
    kwargs: dict[str, Any] = {}
    for key, value in raw.items():
        field_def = known[key]
        if isinstance(value, list):
            value = tuple(value)
        # Coerce ints declared as floats and vice versa where unambiguous.
        if field_def.type in ("int", int) and isinstance(value, float) and value.is_integer():
            value = int(value)
        kwargs[key] = value
    try:
        return cls(**kwargs)
    except TypeError as exc:  # pragma: no cover - guarded by unknown-key check
        raise ConfigError([f"section '{name}': {exc}"]) from exc


def config_from_dict(raw: Mapping[str, Any] | None) -> Config:
    """Build a :class:`Config` from a plain mapping (JSON/YAML/dict)."""
    raw = dict(raw or {})
    unknown = sorted(set(raw) - set(_SECTION_TYPES) - {"mode"})
    if unknown:
        raise ConfigError([f"unknown top-level section(s): {', '.join(unknown)}"])

    mode_raw = raw.get("mode", Mode.PAPER.value)
    try:
        mode = Mode(mode_raw) if not isinstance(mode_raw, Mode) else mode_raw
    except ValueError:
        raise ConfigError(
            [f"mode must be one of {[m.value for m in Mode]}, got {mode_raw!r}"]
        ) from None

    sections = {
        name: _build_section(name, cls, raw.get(name))
        for name, cls in _SECTION_TYPES.items()
    }
    return Config(mode=mode, **sections)


def default_config() -> Config:
    """The shipped defaults: paper mode, conservative risk, all filters on."""
    return Config()


def iter_config_fields(cfg: Config) -> Iterable[tuple[str, Any]]:
    """Yield (dotted_path, value) for every leaf field - used by the optimizer."""
    for section in dataclasses.fields(cfg):
        value = getattr(cfg, section.name)
        if dataclasses.is_dataclass(value):
            for leaf in dataclasses.fields(value):
                yield f"{section.name}.{leaf.name}", getattr(value, leaf.name)
        else:
            yield section.name, value

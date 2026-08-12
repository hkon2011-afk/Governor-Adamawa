"""Symbol screening and ranking.

The configured symbol list is a set of *candidates*. Each one must pass a
liquidity and tradability screen before the strategy is allowed near it,
because mean reversion in an illiquid market is an illusion produced by a wide
spread: the "deviation" is the spread, and it cannot be captured.

Screen (all must pass):
  * 24h quote volume above the floor
  * spread below the cap
  * order-book depth above the floor
  * expected slippage for our own order size below the cap
  * ATR% inside the configured band - too quiet cannot pay costs, too wild
    makes stops meaningless

Ranking blends normalised volume, tightness of spread and depth into a single
liquidity score; ties break toward the tighter spread.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from meanrev.config.schema import Side, UniverseConfig
from meanrev.exchange.base import Exchange, ExchangeError


@dataclass(frozen=True)
class SymbolAssessment:
    """Screen result for one symbol."""

    symbol: str
    eligible: bool
    score: float = 0.0
    quote_volume_24h: float = 0.0
    spread_bps: float = float("nan")
    depth_quote: float = 0.0
    expected_slippage_bps: float = float("nan")
    atr_pct: float = float("nan")
    reasons: tuple[str, ...] = ()

    def describe(self) -> str:
        status = "eligible" if self.eligible else "rejected"
        detail = f" ({'; '.join(self.reasons)})" if self.reasons else ""
        return (
            f"{self.symbol}: {status} score={self.score:.3f} "
            f"vol={self.quote_volume_24h:,.0f} spread={self.spread_bps:.2f}bps "
            f"depth={self.depth_quote:,.0f} atr={self.atr_pct:.2f}%{detail}"
        )


@dataclass
class UniverseReport:
    """All assessments plus the selected trading set."""

    assessments: list[SymbolAssessment] = field(default_factory=list)
    selected: list[str] = field(default_factory=list)

    def frame(self) -> pd.DataFrame:
        if not self.assessments:
            return pd.DataFrame()
        return pd.DataFrame([a.__dict__ for a in self.assessments]).sort_values(
            "score", ascending=False
        )

    def summary(self) -> str:
        lines = [a.describe() for a in self.assessments]
        lines.append(f"selected: {', '.join(self.selected) if self.selected else 'none'}")
        return "\n".join(lines)


def screen_symbol(
    symbol: str,
    cfg: UniverseConfig,
    *,
    quote_volume_24h: float,
    spread_bps: float,
    depth_quote: float,
    expected_slippage_bps: float,
    atr_pct: float,
) -> SymbolAssessment:
    """Apply the liquidity screen to pre-fetched market statistics."""
    reasons: list[str] = []
    if not np.isfinite(quote_volume_24h) or quote_volume_24h < cfg.min_quote_volume_24h:
        reasons.append(
            f"24h volume {quote_volume_24h:,.0f} < {cfg.min_quote_volume_24h:,.0f}"
        )
    if not np.isfinite(spread_bps) or spread_bps > cfg.max_spread_bps:
        reasons.append(f"spread {spread_bps:.2f}bps > {cfg.max_spread_bps:.2f}bps")
    if not np.isfinite(depth_quote) or depth_quote < cfg.min_book_depth_quote:
        reasons.append(f"depth {depth_quote:,.0f} < {cfg.min_book_depth_quote:,.0f}")
    if (
        not np.isfinite(expected_slippage_bps)
        or expected_slippage_bps > cfg.max_expected_slippage_bps
    ):
        reasons.append(
            f"expected slippage {expected_slippage_bps:.2f}bps > "
            f"{cfg.max_expected_slippage_bps:.2f}bps"
        )
    if not np.isfinite(atr_pct):
        reasons.append("ATR unavailable")
    elif atr_pct < cfg.min_atr_pct:
        reasons.append(f"ATR {atr_pct:.2f}% < {cfg.min_atr_pct:.2f}% (range too tight to pay costs)")
    elif atr_pct > cfg.max_atr_pct:
        reasons.append(f"ATR {atr_pct:.2f}% > {cfg.max_atr_pct:.2f}% (too volatile)")

    score = _liquidity_score(cfg, quote_volume_24h, spread_bps, depth_quote)
    return SymbolAssessment(
        symbol=symbol,
        eligible=not reasons,
        score=score,
        quote_volume_24h=quote_volume_24h,
        spread_bps=spread_bps,
        depth_quote=depth_quote,
        expected_slippage_bps=expected_slippage_bps,
        atr_pct=atr_pct,
        reasons=tuple(reasons),
    )


def _liquidity_score(
    cfg: UniverseConfig, volume: float, spread_bps: float, depth: float
) -> float:
    """Blend volume, spread tightness and depth into one comparable number."""
    if not np.isfinite(volume) or volume <= 0:
        return 0.0
    volume_score = float(np.log10(max(volume, 1.0)) / np.log10(max(cfg.min_quote_volume_24h, 10.0)))
    spread_score = (
        float(cfg.max_spread_bps / spread_bps) if np.isfinite(spread_bps) and spread_bps > 0 else 0.0
    )
    depth_score = (
        float(depth / cfg.min_book_depth_quote) if np.isfinite(depth) and depth > 0 else 0.0
    )
    if cfg.rank_by == "volume":
        return volume_score
    if cfg.rank_by == "spread":
        return spread_score
    return float(0.5 * volume_score + 0.3 * min(spread_score, 5.0) + 0.2 * min(depth_score, 5.0))


class UniverseScreener:
    """Fetches live market statistics and applies the screen."""

    def __init__(self, exchange: Exchange, cfg: UniverseConfig) -> None:
        self.exchange = exchange
        self.cfg = cfg

    def assess(
        self, symbol: str, *, atr_pct: float = float("nan"), order_notional: float = 1_000.0
    ) -> SymbolAssessment:
        try:
            ticker = self.exchange.fetch_ticker(symbol)
            book = self.exchange.fetch_order_book(symbol, limit=20)
        except ExchangeError as exc:
            return SymbolAssessment(
                symbol=symbol, eligible=False, reasons=(f"market data unavailable: {exc}",)
            )
        slippage = book.expected_slippage_bps(order_notional, Side.LONG)
        return screen_symbol(
            symbol,
            self.cfg,
            quote_volume_24h=ticker.quote_volume_24h,
            spread_bps=ticker.spread_bps,
            depth_quote=book.depth_quote(),
            expected_slippage_bps=slippage,
            atr_pct=atr_pct,
        )

    def select(
        self, atr_by_symbol: dict[str, float] | None = None, *, order_notional: float = 1_000.0
    ) -> UniverseReport:
        """Screen every candidate and return the ranked, capped trading set."""
        atr_by_symbol = atr_by_symbol or {}
        assessments = [
            self.assess(
                symbol,
                atr_pct=atr_by_symbol.get(symbol, float("nan")),
                order_notional=order_notional,
            )
            for symbol in self.cfg.symbols
        ]
        eligible = sorted(
            (a for a in assessments if a.eligible), key=lambda a: a.score, reverse=True
        )
        selected = [a.symbol for a in eligible[: self.cfg.max_active_symbols]]
        return UniverseReport(assessments=assessments, selected=selected)

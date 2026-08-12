"""meanrev - a statistically-gated crypto mean-reversion trading bot.

Public entry points:

    from meanrev import load_config, BacktestEngine, Trader

The package defaults to PAPER mode everywhere. Live trading requires an
explicit configuration change *and* a runtime confirmation; see README.md.
"""

from meanrev.config.loader import load_config
from meanrev.config.schema import Config, Mode, Regime, Side, default_config

__version__ = "0.1.0"

__all__ = [
    "Config",
    "Mode",
    "Regime",
    "Side",
    "default_config",
    "load_config",
    "__version__",
]


def __getattr__(name: str):
    """Lazily expose the heavy entry points without importing them at startup."""
    if name == "BacktestEngine":
        from meanrev.backtest.engine import BacktestEngine

        return BacktestEngine
    if name == "Trader":
        from meanrev.live.trader import Trader

        return Trader
    raise AttributeError(f"module 'meanrev' has no attribute {name!r}")

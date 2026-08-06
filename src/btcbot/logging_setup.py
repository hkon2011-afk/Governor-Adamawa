"""Logging configuration.

Two sinks:

* stdout  -- human-readable (or JSON when ``LOG_JSON=true``, for log shippers)
* rotating file -- ``logs/btcbot.log``, 10 MB x 5, so a long-running VPS
  deployment cannot fill its disk

A dedicated ``btcbot.trades`` logger writes an append-only trade audit file that
is never truncated by the normal rotation, because trade history is evidence.
"""

from __future__ import annotations

import json
import logging
import logging.handlers
import sys
from pathlib import Path
from typing import Any

_CONFIGURED = False

# Attributes present on every LogRecord; anything else is caller-supplied extra.
_RESERVED = {
    "args", "asctime", "created", "exc_info", "exc_text", "filename", "funcName",
    "levelname", "levelno", "lineno", "module", "msecs", "message", "msg", "name",
    "pathname", "process", "processName", "relativeCreated", "stack_info",
    "thread", "threadName", "taskName",
}


class JsonFormatter(logging.Formatter):
    """Emit one JSON object per line, including any ``extra=`` fields."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for key, value in record.__dict__.items():
            if key not in _RESERVED and not key.startswith("_"):
                payload[key] = value
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, default=str)


class ConsoleFormatter(logging.Formatter):
    """Compact, colourised console output.

    Colour is only enabled for a TTY so piped/redirected logs stay clean.
    """

    COLORS = {
        "DEBUG": "\033[36m",
        "INFO": "\033[32m",
        "WARNING": "\033[33m",
        "ERROR": "\033[31m",
        "CRITICAL": "\033[41;97m",
    }
    RESET = "\033[0m"

    def __init__(self, use_color: bool = True) -> None:
        super().__init__(
            fmt="%(asctime)s %(levelname)-8s %(name)-24s %(message)s",
            datefmt="%Y-%m-%d %H:%M:%S",
        )
        self.use_color = use_color

    def format(self, record: logging.LogRecord) -> str:
        text = super().format(record)
        if self.use_color:
            color = self.COLORS.get(record.levelname, "")
            if color:
                text = f"{color}{text}{self.RESET}"
        return text


def setup_logging(
    level: str = "INFO",
    log_dir: Path | str = "logs",
    json_output: bool = False,
    quiet_console: bool = False,
) -> None:
    """Install handlers on the root logger. Safe to call more than once."""
    global _CONFIGURED
    if _CONFIGURED:
        return

    log_path = Path(log_dir)
    log_path.mkdir(parents=True, exist_ok=True)

    root = logging.getLogger()
    root.setLevel(getattr(logging, level.upper(), logging.INFO))
    root.handlers.clear()

    if not quiet_console:
        console = logging.StreamHandler(sys.stdout)
        console.setFormatter(
            JsonFormatter() if json_output else ConsoleFormatter(use_color=sys.stdout.isatty())
        )
        root.addHandler(console)

    file_handler = logging.handlers.RotatingFileHandler(
        log_path / "btcbot.log", maxBytes=10 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    file_handler.setFormatter(JsonFormatter() if json_output else logging.Formatter(
        "%(asctime)s %(levelname)-8s %(name)s %(message)s"
    ))
    root.addHandler(file_handler)

    # Errors get their own file so an operator can triage without grepping.
    error_handler = logging.handlers.RotatingFileHandler(
        log_path / "errors.log", maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8"
    )
    error_handler.setLevel(logging.ERROR)
    error_handler.setFormatter(JsonFormatter())
    root.addHandler(error_handler)

    # Append-only trade audit trail, kept separate from operational logs.
    trade_logger = logging.getLogger("btcbot.trades")
    trade_handler = logging.FileHandler(log_path / "trades.log", encoding="utf-8")
    trade_handler.setFormatter(JsonFormatter())
    trade_logger.addHandler(trade_handler)
    trade_logger.propagate = True

    # Third-party libraries are chatty at DEBUG; keep them at WARNING.
    for noisy in ("httpx", "httpcore", "websockets", "asyncio", "aiosqlite", "uvicorn.access"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    _CONFIGURED = True


def get_logger(name: str) -> logging.Logger:
    """Return a namespaced logger (``btcbot.<name>``)."""
    return logging.getLogger(f"btcbot.{name}" if not name.startswith("btcbot") else name)


def reset_logging() -> None:
    """Tear down handlers so tests can reconfigure logging."""
    global _CONFIGURED
    logging.getLogger().handlers.clear()
    logging.getLogger("btcbot.trades").handlers.clear()
    _CONFIGURED = False

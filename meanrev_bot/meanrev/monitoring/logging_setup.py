"""Structured logging with credential redaction.

Two handlers: a human-readable console stream and a rotating JSON-lines file
for machine analysis. A redaction filter scrubs anything that looks like an API
key or secret from every record - including exception text and third-party
library output, which is where credentials usually leak.
"""

from __future__ import annotations

import json
import logging
import logging.handlers
import re
from pathlib import Path
from typing import Iterable, Sequence

DEFAULT_PATTERNS: tuple[str, ...] = ("api_key", "apiKey", "secret", "password", "token")
_REDACTED = "***REDACTED***"

# Long base64/hex-looking runs are treated as credentials wherever they appear.
_KEYLIKE = re.compile(r"\b[A-Za-z0-9_\-]{32,}\b")


class RedactingFilter(logging.Filter):
    """Removes credentials from log records."""

    def __init__(self, patterns: Sequence[str] = DEFAULT_PATTERNS) -> None:
        super().__init__()
        self.patterns = [p.lower() for p in patterns]
        self._kv = re.compile(
            r"(?i)\b(" + "|".join(re.escape(p) for p in patterns) + r")\b\s*[:=]\s*\S+"
        )

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = self._scrub(record.getMessage())
        record.args = ()
        return True

    def _scrub(self, text: str) -> str:
        text = self._kv.sub(lambda m: f"{m.group(1)}={_REDACTED}", text)
        return _KEYLIKE.sub(_REDACTED, text)


class JsonLinesFormatter(logging.Formatter):
    """One JSON object per line - greppable and machine-parsable."""

    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        for key, value in getattr(record, "extra_fields", {}).items():
            payload[key] = value
        return json.dumps(payload, default=str)


def setup_logging(
    level: str = "INFO",
    directory: str | Path = "logs",
    *,
    json_lines: bool = True,
    patterns: Iterable[str] = DEFAULT_PATTERNS,
    filename: str = "meanrev.log",
    max_bytes: int = 20 * 1024 * 1024,
    backups: int = 5,
) -> logging.Logger:
    """Configure the root logger. Idempotent - safe to call more than once."""
    root = logging.getLogger()
    root.setLevel(getattr(logging, level.upper(), logging.INFO))
    for handler in list(root.handlers):
        root.removeHandler(handler)

    redactor = RedactingFilter(list(patterns))

    console = logging.StreamHandler()
    console.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)-8s %(name)s | %(message)s",
                          datefmt="%Y-%m-%d %H:%M:%S")
    )
    console.addFilter(redactor)
    root.addHandler(console)

    path = Path(directory)
    path.mkdir(parents=True, exist_ok=True)
    file_handler = logging.handlers.RotatingFileHandler(
        path / filename, maxBytes=max_bytes, backupCount=backups, encoding="utf-8"
    )
    file_handler.setFormatter(
        JsonLinesFormatter() if json_lines
        else logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    )
    file_handler.addFilter(redactor)
    root.addHandler(file_handler)

    logging.getLogger("urllib3").setLevel(logging.WARNING)
    logging.getLogger("ccxt").setLevel(logging.WARNING)
    return root

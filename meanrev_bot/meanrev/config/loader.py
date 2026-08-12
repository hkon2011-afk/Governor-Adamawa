"""Configuration loading from JSON/YAML files plus environment overlays.

Precedence (lowest to highest):
    dataclass defaults  <  config file  <  MEANREV_* environment variables
                        <  explicit overrides passed by the caller (CLI flags)

Secrets are never read from config files; only variable *names* are configured.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Mapping

from meanrev.config.schema import Config, ConfigError, config_from_dict

ENV_PREFIX = "MEANREV_"


def _read_structured(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() in (".yaml", ".yml"):
        try:
            import yaml  # type: ignore
        except ImportError as exc:  # pragma: no cover - depends on environment
            raise ConfigError(
                [f"{path}: YAML config requires PyYAML (pip install pyyaml), or use JSON"]
            ) from exc
        data = yaml.safe_load(text)
    else:
        data = json.loads(text)
    if data is None:
        return {}
    if not isinstance(data, Mapping):
        raise ConfigError([f"{path}: top-level config must be a mapping"])
    return dict(data)


def _coerce_scalar(text: str) -> Any:
    lowered = text.strip().lower()
    if lowered in ("true", "false"):
        return lowered == "true"
    if lowered in ("null", "none", ""):
        return None
    try:
        return int(text)
    except ValueError:
        pass
    try:
        return float(text)
    except ValueError:
        pass
    if text.startswith("[") or text.startswith("{"):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text
    if "," in text:
        return [part.strip() for part in text.split(",") if part.strip()]
    return text


def env_overrides(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Collect ``MEANREV_SECTION__KEY=value`` overrides as dotted paths.

    ``MEANREV_MODE=paper`` maps to ``mode``;
    ``MEANREV_RISK__RISK_PER_TRADE_PCT=0.5`` maps to ``risk.risk_per_trade_pct``.
    """
    environ = os.environ if environ is None else environ
    out: dict[str, Any] = {}
    for key, value in environ.items():
        if not key.startswith(ENV_PREFIX):
            continue
        body = key[len(ENV_PREFIX):]
        if not body:
            continue
        parts = [p.lower() for p in body.split("__") if p]
        dotted = ".".join(parts)
        out[dotted] = _coerce_scalar(value)
    return out


def _apply_dotted(data: dict[str, Any], dotted: str, value: Any) -> None:
    parts = dotted.split(".")
    node = data
    for part in parts[:-1]:
        node = node.setdefault(part, {})
        if not isinstance(node, dict):
            raise ConfigError([f"cannot apply override '{dotted}': '{part}' is not a section"])
    node[parts[-1]] = value


def load_config(
    path: str | Path | None = None,
    *,
    overrides: Mapping[str, Any] | None = None,
    use_env: bool = True,
    environ: Mapping[str, str] | None = None,
    validate: bool = True,
) -> Config:
    """Load, merge and validate configuration.

    Raises :class:`ConfigError` listing *all* problems rather than the first.
    """
    data: dict[str, Any] = {}
    if path is not None:
        p = Path(path)
        if not p.exists():
            raise ConfigError([f"config file not found: {p}"])
        data = _read_structured(p)

    if use_env:
        for dotted, value in env_overrides(environ).items():
            _apply_dotted(data, dotted, value)

    for dotted, value in (overrides or {}).items():
        _apply_dotted(data, dotted, value)

    cfg = config_from_dict(data)
    return cfg.validate() if validate else cfg


def save_config(cfg: Config, path: str | Path) -> Path:
    """Write the effective configuration (JSON) for reproducibility."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cfg.to_dict(), indent=2, sort_keys=False), encoding="utf-8")
    return p


def load_credentials(cfg: Config, environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """Read API credentials from the environment. Never logged, never persisted."""
    environ = os.environ if environ is None else environ
    creds = {
        "apiKey": environ.get(cfg.exchange.api_key_env, ""),
        "secret": environ.get(cfg.exchange.api_secret_env, ""),
    }
    password = environ.get(cfg.exchange.api_password_env, "")
    if password:
        creds["password"] = password
    return {k: v for k, v in creds.items() if v}

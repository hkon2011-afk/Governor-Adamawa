"""Configuration validation tests.

The safety invariants encoded in the schema are load-bearing: if these tests
pass but the config layer lets an unsafe value through, every downstream
control is compromised.
"""

from __future__ import annotations

import json

import pytest

from meanrev.config.loader import env_overrides, load_config, load_credentials, save_config
from meanrev.config.schema import Config, ConfigError, Mode, config_from_dict, default_config


def test_defaults_are_valid_and_paper():
    cfg = default_config().validate()
    assert cfg.mode is Mode.PAPER
    assert not cfg.is_live


def test_live_mode_requires_explicit_confirmation():
    with pytest.raises(ConfigError) as exc:
        config_from_dict({"mode": "live"}).validate()
    assert "confirm_live" in str(exc.value)

    cfg = config_from_dict({"mode": "live", "live": {"confirm_live": True}}).validate()
    assert cfg.is_live


def test_martingale_configuration_is_rejected():
    with pytest.raises(ConfigError) as exc:
        config_from_dict({"grid": {"size_scale": 1.5}}).validate()
    assert "martingale" in str(exc.value).lower()


def test_grid_entry_count_is_bounded():
    with pytest.raises(ConfigError):
        config_from_dict({"grid": {"max_entries": 10}}).validate()


def test_risk_per_trade_ceiling_is_enforced():
    with pytest.raises(ConfigError):
        config_from_dict({"risk": {"max_risk_per_trade_pct": 5.0}}).validate()
    with pytest.raises(ConfigError):
        config_from_dict({"risk": {"risk_per_trade_pct": 3.0}}).validate()


def test_loss_limits_must_be_ordered():
    with pytest.raises(ConfigError) as exc:
        config_from_dict(
            {"risk": {"max_daily_loss_pct": 8.0, "max_weekly_loss_pct": 5.0}}
        ).validate()
    assert "max_daily_loss_pct" in str(exc.value)


def test_stop_loss_cannot_be_disabled():
    with pytest.raises(ConfigError):
        config_from_dict({"exit": {"stop_atr_mult": 0.0}}).validate()


def test_timeframes_must_be_ordered_and_nested():
    with pytest.raises(ConfigError):
        config_from_dict(
            {"timeframes": {"execution": "4h", "confirmation": "1h", "trend": "15m"}}
        ).validate()
    with pytest.raises(ConfigError):
        config_from_dict(
            {"timeframes": {"execution": "15m", "confirmation": "35m", "trend": "4h"}}
        ).validate()


def test_edge_must_exceed_costs():
    with pytest.raises(ConfigError) as exc:
        config_from_dict(
            {"entry": {"min_net_edge_bps": 0.1}, "costs": {"taker_fee_bps": 10.0}}
        ).validate()
    assert "negative-expectancy" in str(exc.value)


def test_unknown_keys_are_rejected_not_ignored():
    with pytest.raises(ConfigError) as exc:
        config_from_dict({"risk": {"riskperTrade": 1}})
    assert "unknown key" in str(exc.value)
    with pytest.raises(ConfigError):
        config_from_dict({"nonsense": {}})


def test_all_problems_are_reported_together():
    with pytest.raises(ConfigError) as exc:
        config_from_dict(
            {"risk": {"risk_per_trade_pct": -1.0, "max_concurrent_positions": 0}}
        ).validate()
    assert len(exc.value.problems) >= 2


def test_replace_applies_dotted_overrides():
    cfg = default_config().replace(**{"indicators.bb_period": 30, "risk.risk_per_trade_pct": 0.5})
    assert cfg.indicators.bb_period == 30
    assert cfg.risk.risk_per_trade_pct == 0.5
    with pytest.raises(ConfigError):
        cfg.replace(**{"risk.no_such_key": 1})


def test_warmup_accounts_for_the_trend_timeframe():
    cfg = default_config()
    # 4h trend / 15m execution = 16x multiplier on the indicator warmup.
    assert cfg.warmup_bars == cfg.indicators.warmup_bars * 16


def test_env_overrides_are_parsed():
    overrides = env_overrides(
        {
            "MEANREV_MODE": "backtest",
            "MEANREV_RISK__RISK_PER_TRADE_PCT": "0.4",
            "MEANREV_NEWS__ENABLED": "false",
            "IGNORED": "x",
        }
    )
    assert overrides == {
        "mode": "backtest",
        "risk.risk_per_trade_pct": 0.4,
        "news.enabled": False,
    }


def test_load_config_precedence(tmp_path):
    path = tmp_path / "cfg.json"
    path.write_text(json.dumps({"risk": {"risk_per_trade_pct": 0.4}}))
    cfg = load_config(
        path,
        environ={"MEANREV_RISK__MAX_CONCURRENT_POSITIONS": "2"},
        overrides={"risk.risk_per_trade_pct": 0.3},
    )
    assert cfg.risk.risk_per_trade_pct == 0.3       # explicit override wins
    assert cfg.risk.max_concurrent_positions == 2   # env applied over file


def test_credentials_come_from_environment_only(tmp_path):
    cfg = default_config()
    creds = load_credentials(cfg, {"EXCHANGE_API_KEY": "k", "EXCHANGE_API_SECRET": "s"})
    assert creds == {"apiKey": "k", "secret": "s"}
    # Nothing secret is ever serialised with the config.
    text = json.dumps(cfg.to_dict())
    assert "k" not in json.loads(text).get("exchange", {}).values()
    assert load_credentials(cfg, {}) == {}


def test_roundtrip_serialisation(tmp_path):
    cfg = default_config().replace(**{"universe.symbols": ["BTC/USDT"]})
    path = save_config(cfg, tmp_path / "out.json")
    restored = load_config(path, use_env=False)
    assert restored.universe.symbols == ("BTC/USDT",)
    assert restored.to_dict() == cfg.to_dict()


def test_missing_config_file_is_an_error(tmp_path):
    with pytest.raises(ConfigError):
        load_config(tmp_path / "nope.json")

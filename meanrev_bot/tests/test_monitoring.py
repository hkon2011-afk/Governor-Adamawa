"""Dashboard, logging and CLI tests."""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pandas as pd
import pytest

from meanrev.cli import main
from meanrev.monitoring.dashboard import render_console, render_html
from meanrev.monitoring.logging_setup import setup_logging


def sample_status() -> dict:
    return {
        "mode": "paper",
        "state": "YELLOW",
        "equity": 10_432.19,
        "cash": 10_000.0,
        "unrealised_pnl": 432.19,
        "realised_pnl": 120.0,
        "daily_pnl_pct": 1.2,
        "weekly_pnl_pct": -0.4,
        "drawdown_pct": 2.1,
        "open_positions": 1,
        "trades_today": 3,
        "consecutive_losses": 1,
        "win_rate_pct": 62.5,
        "gate_reasons": [],
        "gate_warnings": ["risk reduced to 50%"],
        "news_status": "US CPI in 95 min",
        "regimes": {"BTC/USDT": "RANGE"},
        "symbols": ["BTC/USDT"],
        "last_update": "2024-03-20T12:00:00+00:00",
        "positions": [
            {"symbol": "BTC/USDT", "side": "long", "quantity": 0.05,
             "entry_price": 42_000.0, "stop_price": 41_000.0, "target_price": 42_800.0,
             "unrealised_pnl": 432.19, "unrealised_r": 0.86, "bars_held": 7,
             "regime_at_entry": "RANGE"},
        ],
        "indicators": {
            "BTC/USDT": {"close": 42_432.0, "bb_lower": 41_900.0, "bb_mid": 42_600.0,
                         "bb_upper": 43_300.0, "rsi": 34.2, "atr": 350.0,
                         "atr_pct": 0.83, "adx": 18.4, "zscore": -1.8,
                         "ema_trend": 42_500.0, "bb_width_pct": 0.42},
        },
    }


# -- console dashboard ---------------------------------------------------------


def test_console_dashboard_shows_the_required_fields():
    panel = render_console(sample_status())
    for fragment in ("REDUCED RISK", "PAPER MODE", "10,432.19", "BTC/USDT",
                     "RANGE", "RSI", "ATR%", "ADX", "US CPI"):
        assert fragment in panel


@pytest.mark.parametrize(
    "state,label",
    [("GREEN", "TRADING ENABLED"), ("YELLOW", "REDUCED RISK"), ("RED", "TRADING DISABLED")],
)
def test_console_dashboard_states(state, label):
    status = sample_status()
    status["state"] = state
    assert label in render_console(status)


def test_console_dashboard_lists_blocking_reasons():
    status = sample_status()
    status["state"] = "RED"
    status["gate_reasons"] = ["news blackout: FOMC in 20 min"]
    panel = render_console(status)
    assert "BLOCKED:" in panel and "FOMC" in panel


def test_console_dashboard_handles_an_empty_account():
    status = sample_status()
    status["positions"] = []
    status["indicators"] = {}
    panel = render_console(status)
    assert "REDUCED RISK" in panel and "Equity" in panel


def test_console_dashboard_accepts_a_trader_status_object():
    class Fake:
        def to_dict(self):
            return sample_status()

    assert "REDUCED RISK" in render_console(Fake())


# -- web dashboard ---------------------------------------------------------------


def test_html_dashboard_is_self_contained():
    html = render_html(7)
    assert "<script>" in html and "</html>" in html
    # No external requests: a strict environment must not need a CDN.
    for forbidden in ("http://", "https://", "cdn.", "<link"):
        assert forbidden not in html
    assert "7000" in html  # refresh interval interpolated


def test_html_dashboard_renders_all_three_states():
    html = render_html()
    for label in ("TRADING ENABLED", "REDUCED RISK", "TRADING DISABLED"):
        assert label in html


# -- logging ----------------------------------------------------------------------


def test_setup_logging_writes_json_lines_and_redacts(tmp_path):
    setup_logging("INFO", tmp_path, json_lines=True, filename="test.log")
    logging.getLogger("meanrev.test").info(
        "connecting with api_key=SUPERSECRETKEYVALUE1234567890abcd"
    )
    for handler in logging.getLogger().handlers:
        handler.flush()

    log_file = Path(tmp_path) / "test.log"
    assert log_file.exists()
    lines = [json.loads(line) for line in log_file.read_text().splitlines() if line.strip()]
    assert lines
    assert "SUPERSECRETKEYVALUE1234567890abcd" not in log_file.read_text()
    assert {"timestamp", "level", "logger", "message"} <= set(lines[-1])
    logging.getLogger().handlers.clear()


def test_setup_logging_is_idempotent(tmp_path):
    setup_logging("INFO", tmp_path, filename="a.log")
    first = len(logging.getLogger().handlers)
    setup_logging("INFO", tmp_path, filename="a.log")
    assert len(logging.getLogger().handlers) == first
    logging.getLogger().handlers.clear()


# -- CLI -----------------------------------------------------------------------------

FAST = [
    "--set", "backtest.warmup_bars=400",
    "--set", "entry.rsi_oversold=40", "--set", "entry.rsi_overbought=60",
    "--set", "entry.zscore_long=-1.3", "--set", "entry.zscore_short=1.3",
    "--set", "entry.min_net_edge_bps=8", "--set", "regime.adx_range_max=25",
]


def test_cli_validate_config_accepts_the_shipped_example(capsys):
    assert main(["validate-config", "-c", "config/config.example.yaml"]) == 0
    out = capsys.readouterr().out
    assert "configuration is valid" in out
    assert "warmup bars" in out


def test_cli_validate_config_reports_an_invalid_file(tmp_path, capsys):
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"risk": {"risk_per_trade_pct": 99.0}}))
    assert main(["validate-config", "-c", str(bad)]) == 1
    assert "INVALID CONFIGURATION" in capsys.readouterr().out


def test_cli_backtest_on_synthetic_data(tmp_path, capsys):
    code = main(["backtest", "--synthetic", "range", "--bars", "3000",
                 "--output", str(tmp_path / "art"), *FAST])
    out = capsys.readouterr().out
    assert "SYNTHETIC" in out                      # the warning is unmissable
    assert "Deployment gate" in out
    assert code in (0, 2)                          # 2 = gate failed, still a clean run
    for name in ("equity.csv", "trades.csv", "rejections.csv", "metrics.json",
                 "config.json"):
        assert (tmp_path / "art" / name).exists()
    metrics = json.loads((tmp_path / "art" / "metrics.json").read_text())
    assert "max_drawdown_pct" in metrics and "profit_factor" in metrics


def test_cli_diagnose_explains_the_binding_constraint(capsys):
    assert main(["diagnose", "--synthetic", "range", "--bars", "3000", *FAST]) == 0
    out = capsys.readouterr().out
    assert "Regime distribution" in out
    assert "condition pass rates" in out
    assert "round-trip cost" in out


def test_cli_gate_prints_the_deployment_ladder(capsys):
    code = main(["gate", "--synthetic", "range", "--bars", "3000",
                 "--simulations", "200", *FAST])
    out = capsys.readouterr().out
    assert "Deployment ladder" in out
    assert "Never deploy full capital" in out
    assert code in (0, 2)


def test_cli_montecarlo_reports_a_distribution(capsys):
    code = main(["montecarlo", "--synthetic", "range", "--bars", "3000",
                 "--simulations", "200", *FAST])
    out = capsys.readouterr().out
    assert code in (0, 1, 2)
    if code != 1:  # 1 = no trades to resample, which is a valid outcome
        assert "probability_of_ruin" in out


def test_cli_rejects_a_malformed_override():
    with pytest.raises(SystemExit):
        main(["backtest", "--synthetic", "range", "--set", "nonsense"])


def test_cli_backtest_without_data_explains_how_to_fetch(tmp_path):
    with pytest.raises(SystemExit) as exc:
        main(["backtest", "--symbols", "NOPE/USDT",
              "--set", f"backtest.data_dir={tmp_path}"])
    assert "meanrev fetch" in str(exc.value)


def test_cli_set_override_works_before_and_after_the_subcommand(capsys):
    main(["--set", "risk.risk_per_trade_pct=0.4", "validate-config"])
    before = capsys.readouterr().out
    main(["validate-config", "--set", "risk.risk_per_trade_pct=0.4"])
    after = capsys.readouterr().out
    assert "0.4%" in before and "0.4%" in after

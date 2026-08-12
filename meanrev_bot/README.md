# meanrev — crypto mean-reversion trading bot

A statistically-gated mean-reversion system for liquid crypto pairs, built to
survive first and profit second. Range detection, multi-timeframe regime
filtering, mandatory stops, risk-derived position sizing, a fail-closed trading
gate, a realistic backtester, walk-forward validation, Monte Carlo stress
testing, paper trading and a monitoring dashboard.

**Default mode is paper trading. Live trading requires two independent,
deliberate switches.**

---

## Honest status — read this first

This repository contains the complete, tested system. It contains **no
performance claims**, because none can be made yet:

- **No backtest has been run on real market data.** The environment this was
  built in has no network access to exchange APIs, so no historical candles
  could be downloaded. Rather than invent numbers, the engine and a `fetch`
  command are provided so you can run it yourself on real data (§ Quick start).
- Results shown by `--synthetic` are **engine validation only**. A synthetic
  Ornstein-Uhlenbeck path is not a market. Those runs prove the machinery
  behaves as specified — it trades ranges, refuses trends, respects limits —
  and say nothing about profitability.
- **The default parameters are unvalidated starting points**, exactly as the
  specification requires. On a pure OU test path the shipped defaults (RSI ≤ 30,
  |z| ≥ 2, ADX < 20, confirmation required) produce very few signals. Whether
  they are appropriately selective or simply too tight is an empirical question
  that only real data can answer — `meanrev diagnose` is built to answer it.

If, after you run the process in § Validation workflow, the strategy fails the
deployment gate: **that is a valid and common outcome.** The correct response is
to not deploy capital, not to loosen thresholds until the report looks better.

---

## Quick start

```bash
pip install -r requirements.txt          # or requirements-core.txt for offline work
export PYTHONPATH=$PWD

# 1. Check the configuration
python -m meanrev.cli validate-config -c config/config.example.yaml

# 2. Download real historical candles (needs network + ccxt)
python -m meanrev.cli fetch --symbols BTC/USDT ETH/USDT --start 2021-01-01

# 3. Understand what the strategy would do BEFORE looking at any P&L
python -m meanrev.cli diagnose --symbols BTC/USDT

# 4. Backtest
python -m meanrev.cli backtest --symbols BTC/USDT --output artifacts/btc

# 5. Validate out of sample, then stress test
python -m meanrev.cli walkforward --symbols BTC/USDT
python -m meanrev.cli montecarlo  --symbols BTC/USDT --simulations 5000

# 6. Paper trade (default mode; no real orders are possible)
python -m meanrev.cli paper --dashboard
```

No network? Everything except `fetch`, live paper feeds and live trading runs
offline:

```bash
python -m meanrev.cli diagnose --synthetic range --bars 20000
python -m meanrev.cli backtest --synthetic switch --bars 26000
```

---

## Project layout

```
meanrev/
  config/        typed schema + loader (env > file > defaults), fail-closed validation
  data/          OHLCV containers, timeframe maths, resampling, causal HTF alignment,
                 loaders/cache, synthetic generators
  indicators/    Bollinger, RSI, ATR, ADX, z-score, VWAP, EMA, Hurst, half-life,
                 and the three-timeframe feature pipeline
  strategy/      regime classifier, stop/target construction, signal engine,
                 universe screening
  risk/          position sizing, portfolio/positions, risk manager, trading gate,
                 circuit breaker
  execution/     transaction-cost model (fees, spread, slippage)
  exchange/      Exchange interface, paper simulator, ccxt adapter
  news/          provider interface, static/HTTP/composite providers, blackout policy
  backtest/      event-driven engine, metrics, walk-forward, Monte Carlo, deployment gate
  optimization/  parameter search with plateau selection + overfitting warnings
  database/      SQLite schema and repository
  live/          trading loop, reconciliation
  monitoring/    console + web dashboard, redacting logger
  cli.py         the command line
tests/           260 tests covering indicators, strategy, risk, execution,
                 backtest, live loop, news, optimisation, dashboard and CLI
docs/DESIGN.md   the mathematics, the failure modes, and every rule in detail
```

---

## Commands

| Command | Purpose |
|---|---|
| `validate-config` | Check a config file; print effective settings and warmup requirement |
| `fetch` | Download and cache historical candles |
| `diagnose` | Regime distribution, indicator percentiles, per-condition pass rates, cost analysis, binding constraint |
| `backtest` | Full metric set, regime/session breakdowns, monthly table, deployment gate |
| `walkforward` | Anchored/rolling folds, parameter stability, out-of-sample metrics |
| `montecarlo` | Resampled drawdown/ruin distributions with cost stress |
| `optimize` | Parameter search with plateau selection and overfitting warnings |
| `gate` | Run the deployment checklist and print the staged rollout ladder |
| `paper` | Paper trading (default) — real prices, simulated fills |
| `live` | Live trading — requires `mode: live` **and** `live.confirm_live: true` **and** typed confirmation |
| `dashboard` | Serve the web dashboard against stored state |

Any config value can be overridden inline: `--set risk.risk_per_trade_pct=0.5`,
or via environment: `MEANREV_RISK__RISK_PER_TRADE_PCT=0.5`.

---

## Validation workflow

Do these in order. Do not skip a step because the previous one looked good.

**1 — Diagnose before you backtest.**

```bash
python -m meanrev.cli diagnose --symbols BTC/USDT
```

Shows the regime mix, indicator distributions, how often each entry condition
passes individually and jointly, and — critically — whether the typical
lower-band-to-mean move even exceeds your round-trip costs. If it does not, the
strategy is structurally unviable on that symbol/timeframe and no amount of
parameter tuning will fix it.

**2 — Backtest with realistic costs.** Set `costs.*` to your venue's actual fee
tier. The defaults (5 bps taker, 2 bps spread, 2 bps slippage → 18 bps round
trip) are reasonable for a major venue at retail tier, and optimistic for a
small one.

**3 — Walk-forward.** In-sample results are not evidence. Watch the efficiency
ratio (OOS ÷ IS expectancy) and whether the selected parameters drift between
folds. Drifting parameters mean the edge is unstable.

**4 — Monte Carlo.** The realised order of wins and losses is arbitrary. Judge
the strategy on the p95 drawdown and the probability of ruin, not the median.

**5 — Deployment gate.** `meanrev gate` runs the checklist and exits non-zero on
failure, so it can be wired into CI.

**6 — Paper trade for 4–8 weeks.** Compare live paper metrics against the
backtest's Monte Carlo interval. A paper run outside that interval means the
model of the market is wrong.

**7 — Micro live, then scale.** Smallest viable size, ≤10% of intended capital,
4+ weeks. Increase only while live results stay inside the Monte Carlo bounds.

---

## Backtesting

```bash
python -m meanrev.cli backtest \
    --symbols BTC/USDT ETH/USDT \
    --start 2021-01-01 --end 2024-12-31 \
    --output artifacts/run1 --db --show-rejections
```

`--output` writes `equity.csv`, `trades.csv`, `rejections.csv`, `metrics.json`
and the exact `config.json` used, so any run is reproducible. `--db` stores the
run in SQLite for later analysis.

**Warmup.** A 200-period EMA on 4h candles needs 3,200 fifteen-minute bars
(~33 days) before the first signal is even considered. `validate-config` prints
the requirement. Data shorter than this produces zero trades — correctly.

**Data quality.** The loader refuses series with <98% bar coverage. Backtests on
gap-ridden data produce precise-looking, meaningless numbers.

---

## Paper trading

```bash
python -m meanrev.cli paper --dashboard --feed exchange
```

Paper mode uses `PaperExchange`, which cannot submit a real order under any
configuration. With `--feed exchange` it prices against the venue's live market
data while simulating fills, including resting limit orders, stop orders that
fill worse than their trigger, partial fills and rejections.

State is persisted to SQLite each cycle, so restarting resumes with the same
daily-loss, drawdown and streak state rather than a permissive clean slate.

---

## Live deployment

Live trading is deliberately awkward to start. All of the following are
required:

1. `mode: live` in the config file
2. `live.confirm_live: true` in the config file
3. typing `I ACCEPT THE RISK` at the prompt (or passing `--yes` in automation)

Before that:

```bash
# API key hygiene - the bot never prints these, and logs are scrubbed
cp .env.example .env      # then fill it in; .env is gitignored
```

On the exchange, the API key **must** have withdrawals disabled and should be
IP-restricted to the host running the bot. Use the venue's testnet first
(`exchange.testnet: true`).

Recommended systemd unit:

```ini
[Unit]
Description=meanrev trading bot
After=network-online.target

[Service]
Type=simple
User=meanrev
WorkingDirectory=/opt/meanrev
EnvironmentFile=/opt/meanrev/.env
ExecStart=/opt/meanrev/.venv/bin/python -m meanrev.cli live -c config/live.yaml --yes
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
```

Restart safety: protective stops are placed on the exchange
(`live.place_exchange_stops`), so positions stay protected while the bot is
down; on restart it reconciles against the venue, adopts the venue's view on any
disagreement, and pauses new entries until a human acknowledges the discrepancy.

---

## Monitoring

The web dashboard (`--dashboard`, default `http://127.0.0.1:8787`) and the
console panel both show equity, cash, open positions with unrealised P&L and R,
today's and this week's P&L, drawdown, trades today, win rate, per-symbol
regime, Bollinger/RSI/ATR/ADX/z-score, news blackout status, and a single
unambiguous banner:

```
🟢 TRADING ENABLED     🟡 REDUCED RISK     🔴 TRADING DISABLED
```

with the blocking reasons listed. Bind the dashboard to localhost only.

**Logging.** Every decision is logged, including rejected trades with a
machine-readable code (`rsi`, `zscore`, `regime`, `no_band_touch`,
`breakeven_win_rate`, `risk_limit`, `news_blackout`, …). Rejection statistics
are the primary tool for understanding why the bot is not trading. Logs are
JSON-lines with a redaction filter that scrubs credentials from every record.

---

## Database

SQLite by default (`data/meanrev.db`); the schema in
`meanrev/database/schema.sql` is PostgreSQL-compatible apart from two noted
dialect differences. Tables: `runs`, `trades` (with the full indicator snapshot
at entry), `rejections`, `orders`, `equity_snapshots`, `bot_state`, `events`,
`reconciliations`.

---

## Testing

```bash
python -m pytest              # 260 tests, ~3 min
python -m pytest --cov=meanrev --cov-report=term-missing
```

81% line coverage. It includes indicator correctness *and causality*
(appending future bars must not change past values), multi-timeframe alignment,
signal logic, position sizing, every risk limit, the anti-martingale invariant,
circuit breakers, news fail-safe behaviour, order semantics, exchange failures
and retries, partial fills, reconciliation mismatches, restart recovery,
duplicate-order suppression, and several bugs found while building this that
would each have cost real money:

* a resting limit entry that fills unnoticed, leaving an **unprotected,
  untracked position** invisible to every risk limit;
* an exchange-side stop filling while the bot is between cycles, after which the
  bot's own exit order would have **opened an opposite position**;
* reconciliation running before fill settlement, which **discarded the trade
  record entirely** — hiding the loss from the daily-loss limit;
* several symbols approved on the same bar each seeing a stale position count,
  **breaching the concurrency cap** at fill time;
* a news filter that reported "all clear" when it had never successfully
  fetched a calendar;
* the guarantee that **exits are never blocked by the gate that blocks
  entries**.

---

## What this is not

- Not a guarantee of profit. There is no such thing.
- Not a high-frequency system: it makes decisions on 15-minute bars.
- Not suitable for illiquid pairs — the screen exists to refuse them.
- Not a set-and-forget product. It needs a maintained calendar, monitoring, and
  a human who reads the rejection logs.

## Risk warning

Trading cryptocurrency involves substantial risk of loss, including total loss
of capital. Backtested and paper-traded results do not predict future returns.
This software is a research tool provided as-is, without warranty. You are
responsible for every order it places. Never risk money you cannot afford to
lose.

---

`docs/DESIGN.md` contains the mathematics, the failure analysis, and the exact
specification of every rule.

# btcbot

A conservative, confluence-based **BTC/USDT trading bot for Binance**, built for
capital preservation first and consistent risk-adjusted returns second.

It is designed to trade **rarely and selectively**: multi-timeframe trend
agreement, a ten-condition confluence score, hard market-condition vetoes, and
five independent circuit breakers. Most of the code exists to decide *not* to
trade.

> **This software does not make money by existing.** It is a framework for
> executing a specific, disciplined strategy. Whether that strategy is
> profitable depends on market conditions, your costs, and your parameters —
> and it will have losing months. Read **[docs/risk_disclaimer.md](docs/risk_disclaimer.md)**
> before running it with real funds.

---

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [Strategy in one page](#strategy-in-one-page)
- [Risk model](#risk-model)
- [Project layout](#project-layout)
- [Commands](#commands)
- [Dashboard](#dashboard)
- [Testing](#testing)
- [Sample backtest](#sample-backtest)
- [Known limitations](#known-limitations)
- [Future improvements](#future-improvements)
- [Documentation](#documentation)

---

## What it does

| | |
|---|---|
| **Market** | BTC/USDT on Binance Spot (single pair, by design) |
| **Direction** | 4H trend sets it; 1H must agree; disagreement means no trade |
| **Entries** | 15m (or 5m) — at least 5 of 10 independent conditions must align |
| **Stops** | ATR-based, widened to sit beyond structure, never removed or loosened |
| **Targets** | Scaled ladder at 1.5R and 3R, capped at genuine overhead structure |
| **Risk** | 0.5–1% of equity per trade, 2% daily loss halt, 3-loss pause, 15% kill switch |
| **Modes** | Live · Paper (live data, simulated fills) · Backtest · Walk-forward |
| **Ops** | Async, auto-reconnecting websockets, SQLite/Postgres journal, Telegram alerts, web dashboard, Docker |

---

## Quick start

Requires **Python 3.12+**.

```bash
git clone https://github.com/hkon2011-afk/governor-adamawa.git
cd governor-adamawa

python3.12 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

cp .env.example .env && chmod 600 .env   # edit: keys are only needed for live
```

Verify the install:

```bash
btcbot version
btcbot config          # prints effective settings; never prints secrets
pytest -q              # 277 tests
```

Backtest, then paper trade:

```bash
btcbot data download --years 3      # ~8 MB of 15m klines into data/
btcbot backtest --years 3           # historical simulation
btcbot run --mode paper             # live data, simulated fills, dashboard on :8000
```

Going live is a separate, deliberate step:

```bash
btcbot run --mode live --yes-i-understand-the-risk
```

The flag is required. A typo must never be able to start risking real money.

---

## Strategy in one page

Every closed entry-timeframe bar goes through three stages. **Any** stage can
reject; only a bar that survives all three is traded.

### 1. Mandatory gates (vetoes — cannot be outvoted)

| Gate | Rejects when |
|---|---|
| Trend alignment | 4H and 1H disagree, or either is neutral |
| Trend strength | 1H ADX below `min_adx` (default 20) — a ranging market |
| Volume floor | Bar volume below 0.7× its 20-bar average — dead tape |
| Volatility band | ATR outside 0.15%–5% of price — noise, or chaos |
| Volatility spike | ATR ≥ 2.5× its own 100-bar average — a shock move |
| Spread | Top-of-book spread wider than 6 bps |
| Session | A configured low-liquidity UTC hour (default 22:00–02:00) |
| News | Inside the blackout window around a scheduled macro release |

These are separate from the score on purpose. A gate encodes *"this system has
no edge here at all"*; the score encodes *"how much evidence supports this
particular entry"*. Merging them would let strong momentum talk the bot into
trading a CPI print.

### 2. Confluence score (≥ 5 of 10 must pass)

| # | Condition | Passes when |
|---|---|---|
| 1 | `ema_alignment` | Price > EMA50 > EMA200 on the entry timeframe |
| 2 | `rsi_zone` | RSI in 45–68 **and** rising (not yet overbought) |
| 3 | `macd_momentum` | MACD above signal with an expanding histogram |
| 4 | `volume_surge` | Volume ≥ 1.2× its average |
| 5 | `pullback_quality` | Price within 2 ATR of EMA50 — not chasing |
| 6 | `support_confluence` | A tested support within 1 ATR below |
| 7 | `vwap_position` | Price above session VWAP |
| 8 | `bollinger_room` | Price below the upper band — room to run |
| 9 | `candle_confirmation` | Bullish bar closing in the top 40% of its range |
| 10 | `market_structure` | Confirmed higher highs and higher lows |

Short entries mirror this exactly, and are **disabled by default** — a spot
account cannot sell what it does not hold.

### 3. Trade construction

- **Stop**: the wider of `1.8 × ATR` and *just beyond the last confirmed swing*,
  capped at 1.5× the ATR distance. Wider than noise, never absurd.
- **Targets**: 1.5R (half the position) and 3R (the rest), with the final leg
  capped just short of any well-tested level ≥ 1R away that sits in the path.
- **Reject** if the resulting reward:risk is below 2.0 — however good the setup
  looked.

Then, while the trade is open: break-even at +1R, ATR trailing stop from +1.5R,
time stop at 200 bars, and an immediate exit if the 4H trend flips against it.

Full detail: **[docs/strategy.md](docs/strategy.md)**.

---

## Risk model

Five independent circuit breakers, in the order they bite:

| Breaker | Default | Effect |
|---|---|---|
| Per-trade risk | 0.75% of equity | Position sized so a stop-out costs exactly this |
| Daily loss | −2% | Stops trading until 00:00 UTC |
| Loss streak | 3 in a row | 12-hour cooldown, then the counter resets |
| Trades per day | 3 | Anti-overtrading cap |
| Max drawdown | −15% | **Kill switch** — requires manual intervention |

Enforced as code-level invariants that raise rather than log:

- a stop may only ever move **toward** price (`tighten_stop` cannot express a widening);
- **never average down** — adding to a losing position raises `GuardViolation`;
- a position that cannot get a protective stop placed is **closed immediately**;
- position size is re-validated against the risk budget *after* the fill.

> **Spot sizing caveat.** On spot you cannot hold more than 100% of your
> balance, so the achievable risk is
> `min(risk_per_trade_pct, max_position_pct × stop_distance_pct)`.
> With a 15m ATR stop (~0.6% of price) and the default 95% notional cap, the
> effective risk is ~0.57% — inside the 0.5–1% target band. Lowering
> `max_position_pct` does *not* make you safer in the obvious way: it shrinks
> the risk per trade while leaving the fixed per-round-trip fee unchanged, so
> costs eat a larger share of every trade.

---

## Project layout

```
src/btcbot/
├── cli.py                  Typer CLI: run · backtest · optimize · data · dashboard · report
├── config.py               All tunables (pydantic-settings), validated at startup
├── logging_setup.py        Console + rotating file + separate error and trade-audit logs
├── core/                   enums · domain models · exception hierarchy
├── indicators/
│   ├── core.py             EMA, RSI, MACD, ATR, Bollinger, VWAP, ADX — hand-rolled, Wilder-correct
│   └── structure.py        Swing pivots, clustered support/resistance, structure bias
├── strategy/
│   ├── context.py          Multi-timeframe indicator cache; the look-ahead boundary
│   ├── filters.py          The mandatory vetoes
│   └── confluence.py       Scoring, stop placement, target construction
├── risk/
│   ├── manager.py          Sizing and the five circuit breakers
│   ├── stops.py            TP ladder, break-even, ATR trailing, time stop
│   └── guards.py           Invariants that raise: no averaging down, no widening stops
├── exchange/
│   ├── binance_client.py   Async signed REST, request-weight limiter, error mapping
│   ├── binance_ws.py       Kline + user streams, watchdog and backoff reconnection
│   └── paper.py            Simulated broker (same interface as live)
├── execution/
│   ├── engine.py           The orchestrator — identical in live and paper
│   └── order_router.py     Idempotent submission, safe stop replacement
├── backtest/
│   ├── engine.py           Event-driven replay with realistic fills
│   └── walkforward.py      Rolling in-sample/out-of-sample optimisation
├── analytics/metrics.py    Win rate, profit factor, Sharpe, Sortino, drawdown, monthly returns
├── storage/                SQLAlchemy async models and repository
├── notify/telegram.py      Queued, non-blocking alerts
└── dashboard/              Read-only FastAPI monitoring UI
```

---

## Commands

```bash
btcbot run --mode paper                      # trade with live data, simulated fills
btcbot run --mode live --yes-i-understand-the-risk

btcbot data download --years 3               # populate the local kline cache
btcbot data info                             # inspect the cache (gaps, range, count)

btcbot backtest --years 3 -o report.json     # historical simulation
btcbot backtest --data data/BTCUSDT_15m.csv  # use a specific file
btcbot backtest --synthetic                  # smoke test, no network needed

btcbot optimize --train-days 270 --test-days 90   # walk-forward analysis

btcbot dashboard                             # monitoring UI against the database
btcbot report --days 90                      # performance report from the journal
btcbot config                                # effective settings (no secrets)
```

---

## Dashboard

`http://127.0.0.1:8000` while the bot runs. Shows balance, open position with
its live stop and target ladder, unrealised / daily / weekly P&L, win rate,
current and maximum drawdown, an equity curve, recent trades, and the strategy
state — including *why* the last bar was skipped.

It is **read-only**: it cannot place or cancel orders. The web surface is the
most exposed part of the system, and giving it trading authority would turn an
HTTP bug into a financial one.

It has **no authentication**. Keep it on loopback and reach it over SSH:

```bash
ssh -L 8000:127.0.0.1:8000 user@your-vps
```

---

## Testing

```bash
pytest -q                                    # 277 tests
pytest --cov=btcbot --cov-report=term-missing
```

The suite covers indicator maths against hand-computed values, every risk
breaker, the stop engine's intrabar ordering, the paper broker's balance
accounting, database round-tripping, and a full engine lifecycle driven through
a fake exchange. No test touches the network.

The most important one is `test_view_only_uses_bars_up_to_the_index`: it asserts
that an indicator snapshot built at bar *i* over the full history is identical
to one built at the end of a series truncated at *i*. If any future data leaked
into any indicator, that test fails.

---

## Sample backtest

See **[docs/backtesting.md](docs/backtesting.md)** for the full run, its output,
and how to reproduce it.

```bash
python scripts/run_sample_backtest.py        # real data if reachable
```

**On the results shipped in this repository:** they were produced from the
*synthetic* generator, because the environment this was built in has no network
route to `data.binance.vision` or `api.binance.com` (egress blocked by policy).

The synthetic series is a regime-switching random walk. A trend-following
strategy has **no edge on a random walk by construction**, so the expected
result is to lose roughly the trading costs — and that is what happens:

```
3 years, 105,192 bars of 15m data
Equity        : 10,000.00 -> 8,548.71 (-14.51%)
Trades        : 111 (3.1/month)   Win rate: 31.5%   Profit factor: 0.66
Max drawdown  : 15.52%  -- kill switch fired, halting the rest of the run
Fees paid     : 967.13  -- about two-thirds of the total loss
```

What this establishes: the pipeline runs end to end, and the circuit breakers
fire correctly. What it establishes about edge: **nothing**. A positive control
on a cleanly trending synthetic series gives a 75.8% win rate and a 4.52 profit
factor, confirming the engine does capture a trend when one exists.

Run `btcbot data download --years 3` on a machine with Binance access for a
real evaluation — and make sure the window includes 2022.

---

## Known limitations

Stated plainly, because a system whose limits you do not know is a system you
cannot size correctly.

**The strategy**

- It is **trend-following**. It will lose money in extended chop, and its worst
  case is a series of small losses in a market that keeps almost-trending.
- It trades **rarely** (roughly 1–5 times a month at default settings). Small
  samples mean statistical noise dominates for a long time; a hundred trades is
  a *starting point* for judging it, not a verdict.
- It is **long-only by default**, so it sits out bear markets rather than
  profiting from them.
- Fees are a **large share of the risk** on a 15m timeframe. A 0.6% stop and a
  0.2% round-trip cost means costs are ~33% of the amount risked. Higher
  timeframes improve this ratio considerably.

**The backtester**

- No order-book depth, no partial fills, no market impact.
- Stops resolve before take-profits within a bar (OHLC cannot say which came
  first). That is the pessimistic assumption, and it is still an assumption.
- No exchange outages, delistings, or halts.
- Fee tiers and funding are static.
- **Backtest results are an upper bound on live performance, not a forecast.**

**The system**

- One symbol, one open position.
- Take-profit legs are executed by the bot, not resting on the exchange, so
  they do not fill while the bot is down. (Stops *do* rest on the exchange, so
  the downside stays protected.)
- The dashboard has no authentication.
- A flash crash can jump a stop; the realised loss may exceed the intended risk.

---

## Future improvements

Roughly in order of expected value per unit of effort:

1. **Validate on real data first.** Everything below is premature until a
   3-year real-data walk-forward shows an out-of-sample efficiency above ~0.5.
2. **Higher entry timeframe.** A 1H entry variant would cut the fee-to-risk
   ratio by roughly 4× — likely the single largest improvement available.
3. **Maker entries.** Resting limit orders instead of crossing the spread saves
   the taker fee and the slippage, at the cost of missed fills.
4. **Regime classifier.** An explicit trending/ranging/volatile-crash label
   (HMM or a simple decision tree over ADX, ATR percentile and Hurst exponent)
   as an additional gate, rather than the current fixed ADX threshold.
5. **Volatility-scaled position sizing.** Target constant *portfolio*
   volatility rather than constant per-trade risk.
6. **Correlation awareness.** BTC dominance and equity-index correlation as a
   filter — BTC behaves differently when it is trading as a risk asset.
7. **Automated news calendar.** Pull scheduled macro events instead of
   maintaining `STRATEGY_NEWS_TIMES_UTC` by hand.
8. **Multi-symbol** with a portfolio-level risk budget and correlation caps.
9. **Exchange-native OCO** for take-profit legs, so they survive a bot outage.
10. **Prometheus metrics** and alerting on stream health, order latency and
    reconciliation drift.
11. **Dashboard authentication** and TLS, so it can be exposed safely.
12. **Execution algorithms** (TWAP/iceberg) once size is large enough to move
    the book.

---

## Documentation

| Guide | Covers |
|---|---|
| [docs/installation.md](docs/installation.md) | Setup, Python 3.12, dependencies, verification |
| [docs/configuration.md](docs/configuration.md) | Every setting, what it does, and how they interact |
| [docs/strategy.md](docs/strategy.md) | The full strategy rationale and each condition |
| [docs/backtesting.md](docs/backtesting.md) | Running backtests, walk-forward, reading results |
| [docs/deployment.md](docs/deployment.md) | Docker, systemd, VPS hardening, key security |
| [docs/risk_disclaimer.md](docs/risk_disclaimer.md) | **Read before trading real money** |

---

## License

MIT. See [LICENSE](LICENSE).

Trading cryptocurrency carries substantial risk of loss. This software is
provided "as is", without warranty of any kind. You are solely responsible for
any money you trade with it.

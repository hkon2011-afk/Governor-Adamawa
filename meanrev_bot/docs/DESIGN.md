# Design: statistical mean reversion with hard risk limits

This document explains what the system believes, why that belief can pay, when
it demonstrably does not, and exactly how every rule is implemented. Read it
before running anything.

---

## 1. The mathematical hypothesis

Model log price inside a range as a discrete Ornstein-Uhlenbeck (mean-reverting)
process:

```
Δp_t = κ (μ_t − p_{t−1}) + σ ε_t ,     ε_t ~ N(0, 1),  0 < κ < 1
```

where `p = ln(price)`, `μ_t` is a slowly-varying local mean (estimated by a
20-period SMA / Bollinger middle band) and `κ` is the pull-back strength per bar.

Two consequences matter:

**Predictable drift.** The expected next-bar move is proportional to the current
deviation:

```
E[Δp_t | p_{t−1}] = κ (μ − p_{t−1}) = −κ σ_p z_{t−1}
```

with `z = (p − μ)/σ_p` the z-score. Under this model — and only under it —
extreme `z` carries positive expected return toward `μ`. That is the entire
edge. Everything else in the system exists to decide when the model applies.

**A time budget.** The deviation decays geometrically, so the half-life is

```
t½ = −ln 2 / ln(1 − κ)   bars
```

If `t½` is 14 bars, a 15-minute strategy should expect roughly 3.5 hours to
target — and a position still open after several half-lives is evidence that the
model has broken, not that it needs more patience. This is why
`exit.time_stop_bars` exists and defaults to 48 bars (12 hours). The estimator
lives in `indicators/core.py::half_life`, fitted by OLS on
`ΔP_t = λ(P_{t−1} − μ) + ε` with `t½ = −ln2 / ln(1+λ)`.

**Why the bands and the z-score are not two independent conditions.** With
`bb_period == zscore_period` and `bb_std == |zscore_long|`, "price below the
lower band" and `z ≤ −2` are the *same statement* — the band is drawn at exactly
±2σ. Treating them as independent confirmations is double counting. The system
therefore uses them for different jobs: the **band touch** identifies the event,
the **z-score over the touch window** measures its severity, and confirmation is
evaluated on the *current* bar. (Requiring `z ≤ −2` and "closed back inside the
band" on the same bar is algebraically unsatisfiable — an early version of this
code did exactly that and produced zero trades.)

---

## 2. Why mean reversion can work

Three mechanisms, none of which are guaranteed to be present:

1. **Inventory and market making.** Liquidity providers absorb an aggressive
   seller and must re-hedge; that re-hedging pushes price back. The compensation
   for absorbing flow *is* the mean reversion.
2. **Liquidation cascades over-shoot.** Forced selling from leveraged
   liquidations is price-insensitive. Once the forced flow is exhausted, price
   snaps back toward where non-forced participants value it.
3. **Overreaction to non-fundamental information.** Order-book noise, thin books
   at odd hours, and stop-hunting create deviations with no informational
   content, which decay.

Each mechanism is conditional on a *balanced* market. None of them survive a
regime where new information is genuinely arriving.

---

## 3. When it fails — and how each failure is addressed

| Failure mode | What happens | Control in this system |
|---|---|---|
| **Trend** | `μ` itself moves; every "extreme deviation" is the start of a move, not a reversion. Repeated fading is a losing series with unbounded left tail. | 200 EMA on the 4h timeframe + slope + ADX + distance-in-ATR → `STRONG_BULL`/`STRONG_BEAR` regimes block all entries (`strategy/regime.py`) |
| **Volatility regime change** | `σ` jumps; bands widen after the fact, so a "2σ" event is measured with a stale σ and is really 5σ. | ATR expansion ratio, band-width percentile, ROC shock → `HIGH_VOLATILITY` regime + circuit breaker (`risk/gate.py`) |
| **Structural break / news** | The distribution changes discretely. Mean reversion has no view on a Fed decision. | News blackout ±30 min, fails closed when the calendar is unavailable (`news/manager.py`) |
| **Costs exceed the edge** | The mean is 20 bps away and the round trip costs 18 bps. | Explicit cost model, `min_net_edge_bps`, and the breakeven-win-rate gate (`strategy/levels.py`) |
| **Illiquidity** | The "deviation" is the spread. It cannot be captured. | Liquidity screen on volume, spread, depth and book-walk slippage (`strategy/universe.py`) |
| **Left-tail concentration** | High win rate hides the fact that one loss erases twenty wins. | Mandatory stop, ATR-capped stop distance, per-trade risk sizing, Monte Carlo drawdown distribution |
| **Overfitting** | Parameters describe history rather than the market. | Walk-forward with plateau selection, out-of-sample-only reporting, efficiency ratio |

**The honest summary:** this strategy is short volatility and short tail risk.
It produces frequent small wins and infrequent larger losses. The controls above
do not make it safe; they bound how badly it fails.

---

## 4. Exact entry conditions

Evaluated on **closed** bars only; execution is at the next bar's open.
Long side (short is the exact mirror):

| # | Condition | Config | Code |
|---|---|---|---|
| 1 | Features warmed up (200 EMA on 4h exists) | `warmup_bars` | `config/schema.py` |
| 2 | Regime is `RANGE`, or `WEAK_TREND` aligned with the side | `regime.*` | `strategy/regime.py` |
| 3 | Price reached the lower band within `max_bars_since_touch` | `entry.require_band_touch` | `signals.py::_touched_band` |
| 4 | Window RSI low ≤ `rsi_oversold` | `entry.rsi_oversold` | `signals.py` |
| 5 | Window z-score ≤ `zscore_long` | `entry.zscore_long` | `signals.py` |
| 6 | Current close below the rolling mean | — | `signals.py` |
| 7 | ADX < `adx_trend_min` | `regime.adx_trend_min` | `signals.py` |
| 8 | 4h price not ≥ `ema_distance_strong_atr` ATR below its 200 EMA | `regime.ema_distance_strong_atr` | `signals.py` |
| 9 | Confirmation satisfied | `entry.confirmation` | `signals.py::_confirmed` |
| 10 | Valid stop and target constructible | `exit.*` | `levels.py::build_plan` |
| 11 | R:R ≥ `min_reward_risk` **and** breakeven win rate ≤ `max_breakeven_win_rate` **and** net edge ≥ `min_net_edge_bps` | `entry.*` | `levels.py::build_plan` |
| 12 | Risk manager permits (limits, streaks, cooldowns, exposure) | `risk.*` | `risk/manager.py` |
| 13 | Gate is open (news, volatility, spread, depth, API, clock, reconciliation) | `news.*`, `circuit_breaker.*` | `risk/gate.py` |

Confirmation modes: `none`, `candle` (bullish close), `rsi_turn` (RSI turning
up), `close_back_inside` (default — price reclaimed the band), `strict` (all
three). Confirmation is not free: it moves the entry closer to the mean, which
*lowers* R:R. That trade-off is measurable — backtest both.

### The breakeven-win-rate gate

A naive `R:R ≥ 1.5` filter is wrong here. The target is the mean and the stop is
beyond the range boundary, so R:R below 1 is normal and correct. What actually
determines viability is the win rate the geometry demands after costs:

```
p* = (stop_distance + c) / [(target_distance − c) + (stop_distance + c)]
```

with `c` the per-unit round-trip cost. The trade is refused when `p*` exceeds
`entry.max_breakeven_win_rate` (default 0.70), because a mean-reversion setup
needing better than ~70% accuracy has no realistic margin for error.

---

## 5. Exact exit conditions

Checked in this order, every bar, and **never gated** by news/volatility/risk
state — protection always runs:

1. **Stop** (`low ≤ stop` for a long). If the bar *opened* through the stop, the
   fill is modelled at the open, not the stop (`stop_gap`).
2. **Target** (`high ≥ target`). When both stop and target are touched in the
   same bar, the **stop is assumed to fill first** — the conservative
   assumption, since intrabar path is unknown.
3. **Breakeven / trailing stop adjustment** (`exit.breakeven_at_r`,
   `exit.trail_atr_mult`; both default off).
4. **Time stop** — `exit.time_stop_bars` reached.
5. **Regime invalidation** — a `STRONG_*` regime against the position, or
   `HIGH_VOLATILITY`.
6. **Opposite band** — price reached the far side of the range.

**Stop construction** (`exit.stop_mode`): `atr` (k·ATR), `band` (beyond the
Bollinger band + buffer — the price at which "we are in a range" is false),
`swing` (beyond the recent extreme + buffer), or `widest` (the furthest of the
three, the default). Every stop is floored at 0.35 ATR (inside noise otherwise)
and capped at `exit.max_stop_atr` — an uncapped structural stop silently
multiplies per-trade risk once size is derived from it.

**Target construction** (`exit.take_profit_mode`): `bb_mid`, `rolling_mean`,
`vwap`, `atr`, or `conservative` (default) which takes the **nearest** valid
mean estimate. Assuming the full reversion completes is the most common way a
mean-reversion backtest flatters itself.

---

## 6. The risk model

```
quantity = (equity × risk_per_trade_pct / 100) / |entry − stop|
```

then clipped by, in order: max position notional, per-asset exposure, portfolio
exposure, exchange max quantity, exchange lot size (rounded **down**), and
exchange minimum notional (below which the trade is skipped, not shrunk).

Hard limits, all latching:

| Limit | Default | Reset |
|---|---|---|
| Risk per trade | 0.25% | — |
| Max daily loss | 2% | next UTC day |
| Max weekly loss | 5% | next ISO week |
| Max drawdown | 10% | **manual only** (`reset_drawdown_halt`) |
| Consecutive losses | 4 | a winning trade |
| Max concurrent positions | 3 | — |
| Portfolio exposure | 10% | — |
| Trades per day | 12 | next UTC day |

**Anti-martingale is structural, not advisory.** The only lever the risk manager
has over size is a multiplier constrained to `[0, 1]`, clamped inside
`size_position`. Losses can *reduce* size (drawdown throttle, loss-streak
throttle); no code path can increase it. `grid.size_scale > 1.0` is rejected by
config validation, and scale-in legs shrink geometrically.

Risk state is persisted every cycle: a restart resumes with the same daily-loss
and drawdown state instead of a permissive clean slate.

---

## 7. The market-regime model

Priority order — first match wins (`strategy/regime.py`):

1. `HIGH_VOLATILITY` — ATR ratio ≥ `atr_expansion_ratio`, band width at or above
   the `bbw_percentile_high` percentile of its own history, or |ROC| ≥
   `abnormal_move_pct`.
2. `STRONG_BULL` / `STRONG_BEAR` — 4h price on one side of its 200 EMA **and**
   EMA slope ≥ `ema_slope_strong_pct` **and** (ADX ≥ `adx_trend_min` or distance
   ≥ `ema_distance_strong_atr` ATR).
3. `WEAK_TREND` — ADX ≥ `adx_range_max` or a meaningful EMA slope. Entries are
   permitted only *with* the drift.
4. `RANGE` — the approved regime.
5. `NEWS_RISK` — injected by the gate, not derived from price.
6. `UNKNOWN` — insufficient data. Never tradeable.

Higher-timeframe values are joined onto the execution index with a one-bar
forward shift (`data/ohlcv.py::align_to_index`), so a 4h value is only visible
after that 4h bar has closed. This single function is what keeps the
multi-timeframe logic free of look-ahead.

---

## 8. The news filter

- Blocks new entries from 30 minutes before to 30 minutes after any qualifying
  event (both configurable).
- Providers implement one method and **must raise** rather than return an empty
  list on failure: "no events" and "cannot tell" are different answers, and
  conflating them is how a bot trades into an FOMC print.
- If the calendar cannot be retrieved and `news.fail_safe` is true (default),
  **all** new entries are blocked — including in backtests, where the same code
  path produces the blackout mask.
- Existing positions are not force-closed by default; their stops remain the
  protection. `close_positions_before_event` opts into flattening.

Shipped providers: `static_calendar` (local JSON, no network dependency),
`HttpCalendarProvider` (inject a fetcher + parser for any vendor),
`CompositeProvider` (merges several; any failure fails the lookup by default).

---

## 9. Backtesting methodology

**Bar lifecycle** (`backtest/engine.py`) — the ordering *is* the methodology:

```
for each bar t:
  1. fill entry orders generated by bar t−1's close, at bar t's OPEN + slippage
  2. manage open positions against bar t's high/low
       - stop assumed to fill before target when both are touched
       - a gap through the stop fills at the open, not the stop price
  3. time-stop / regime-invalidation exits at bar t's CLOSE
  4. mark equity, update the risk manager
  5. evaluate signals on bar t's CLOSED data -> pending order for t+1
```

**Costs**: taker/maker fees, half-spread on every crossing, fixed + spread-
proportional slippage, and a larger figure for stop fills. Every cost pushes the
fill against the trader; there is no path where modelled slippage helps.

**Metrics**: total and annualised return, CAGR, max drawdown and its duration,
volatility, downside deviation, Ulcer index, Sharpe, Sortino, Calmar, recovery
factor, profit factor, win rate, expectancy (currency and R), payoff ratio,
average/largest win and loss, average holding time, consecutive wins/losses,
trades per week, fees, slippage, cost drag, monthly return table, best/worst
month, exposure.

**Walk-forward** (`backtest/walkforward.py`): consecutive train → validate →
test folds, anchored or rolling. Parameter selection uses a **plateau score**
(the mean objective over a parameter's neighbourhood minus its dispersion), not
the single best point — an isolated peak on a noisy surface is noise. Only the
test windows are reported. The efficiency ratio (OOS expectancy ÷ IS
expectancy) is the headline overfitting diagnostic.

**Monte Carlo** (`backtest/montecarlo.py`): shuffle / bootstrap / block-bootstrap
of the trade sequence in return-on-equity space (so compounding is preserved),
with a cost-multiplier stress. Reports drawdown percentiles, probability of
ruin, probability of loss, expected worst losing streak and return confidence
intervals — distributions, never a single number.

**Deployment gate** (`backtest/validation.py`): pre-agreed thresholds evaluated
as a checklist, with each measured value shown. Failing it is a result, not an
invitation to re-tune.

---

## 10. Deployment architecture

```
                 ┌──────────────┐
   exchange ───► │  Data layer  │ candles, ticker, order book, clock skew
   (ccxt)        └──────┬───────┘
                        ▼
                 ┌──────────────┐
                 │  Indicators  │ causal, 3 timeframes, HTF shifted one bar
                 └──────┬───────┘
                        ▼
            ┌───────────────────────┐
            │ Regime classifier     │ RANGE / WEAK / STRONG_* / HIGH_VOL
            └───────────┬───────────┘
                        ▼
            ┌───────────────────────┐   rejections (code + detail) ──► DB
            │ Signal engine         │
            └───────────┬───────────┘
                        ▼
        ┌───────────────────────────────┐
        │ Trading gate (FAIL CLOSED)    │ news · volatility · spread · depth
        │                               │ API health · clock · reconciliation
        └───────────────┬───────────────┘
                        ▼
            ┌───────────────────────┐
            │ Risk manager          │ daily/weekly/drawdown/streak limits
            └───────────┬───────────┘   size = risk ÷ stop distance
                        ▼
            ┌───────────────────────┐
            │ Execution / exchange  │ paper simulator OR ccxt adapter
            └───────────┬───────────┘   exchange-side protective stops
                        ▼
            ┌───────────────────────┐
            │ Reconciler            │ exchange is the source of truth
            └───────────┬───────────┘
                        ▼
              SQLite ── trades · rejections · orders · equity · state · events
                        │
                        ▼
                   Dashboard (console + web)
```

The strategy layer never imports an exchange type: it consumes a
`FeatureRow` and emits a `Signal`. That is what makes the same decision code
run identically in backtest, paper and live — and what makes replaying a live
decision offline meaningful.

---

## 11. Known weaknesses of this implementation

Stated plainly, because a system's limits are part of its specification:

1. **The edge is unproven.** No claim is made that these parameters are
   profitable on any real market. No live or historical results are included
   because this environment has no market-data access (see README §
   "Honest status").
2. **Regime classification lags.** ADX, EMA slope and ATR ratio are all
   trailing. The classifier will be late to the start of every trend; the stop,
   not the classifier, is what bounds that cost.
3. **Intrabar path is unknown.** The engine assumes stop-before-target within a
   bar. This is conservative but it is still an assumption; tick-level
   validation would be required before trusting fine-grained results.
4. **Single position per symbol.** Correlated symbols (BTC and ETH) can produce
   what is effectively one large position. Portfolio exposure caps limit the
   size, but there is no correlation-aware sizing.
5. **Fixed cost assumptions.** Spread and slippage are configured constants, not
   modelled from live book depth per trade. Real slippage varies with size,
   time of day and volatility — precisely when it matters most.
6. **Static calendar.** The shipped news provider reads a local file that a
   human must keep current. A stale file blocks trading (fail-safe), which is
   correct but operationally demanding.
7. **No funding-rate handling.** For perpetual futures, funding is a real,
   recurring cost that this model ignores. Spot markets are unaffected.
8. **Estimation error in σ.** Bollinger σ is itself a noisy estimate on 20 bars;
   the "2σ" threshold is not the 2σ of the true distribution, and crypto returns
   are fat-tailed, so band touches occur more often than a normal model implies.

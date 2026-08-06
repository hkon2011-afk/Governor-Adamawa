# Backtesting

## Getting data

```bash
btcbot data download --years 3          # BTCUSDT 15m -> data/BTCUSDT_15m.csv (~8 MB)
btcbot data info                        # range, gaps, duplicates
```

Data comes from `data.binance.vision` (monthly ZIP archives — a few requests
instead of tens of thousands), topped up from the REST API for the current
month.

**Gaps are reported, never filled.** Exchanges do drop candles during outages.
An interpolated bar would manufacture a trading opportunity that never existed,
so the loader tells you about gaps and leaves them alone.

---

## Running a backtest

```bash
btcbot backtest --years 3
btcbot backtest --data data/BTCUSDT_15m.csv --equity 10000
btcbot backtest --years 3 -o artifacts/report.json     # machine-readable output
btcbot backtest --synthetic                            # smoke test, no network
```

---

## What the backtester does — and does not — model

Four commitments cost reported performance and are the difference between a
backtest that means something and one that does not.

**Signals fire on a bar close; entries fill at the next bar's open.** Filling at
the close of the bar that produced the signal is the most common backtesting
error, and it is worth a large amount of imaginary return.

**Higher timeframes are aggregated from the entry-timeframe data.** A 4H bar
becomes visible only once its final constituent 15m bar has closed. Fetching 4H
candles separately risks misalignment or a partially-formed final bar — either
would let the strategy see a close before it happened.

**Swing pivots are withheld until confirmed.** A pivot at bar *j* is usable only
from bar *j + swing_lookback*. Without this, backtests trade against levels that
had not yet formed — the repainting trap.

**Stops resolve before take-profits within a bar.** OHLC data cannot say which
came first, so the pessimistic reading is used. The alternative flatters every
result, and the difference compounds across thousands of trades.

Fees and slippage are charged on every fill: slippage on market entries and stop
exits, none on resting limit take-profits.

### What it cannot model

Order-book depth, market impact, partial fills, queue position, funding rates,
exchange outages, halts, and changing fee tiers.

**Treat any backtest as an upper bound on live performance, never a forecast.**

---

## Reading the output

```
Equity        : 10,000.00 -> 12,340.00 (+23.40%)
CAGR          : +7.26%
Trades        : 87 (2.4/month, 4.1% time in market)
Win rate      : 41.4% (36W / 51L / 0BE)
Profit factor : 1.62
Expectancy    : +26.90 per trade (+0.34R)
Avg win/loss  : 168.20 / -73.10 (ratio 2.30)
Max drawdown  : 11.20% (1,340.00, 94 days)
Sharpe        : 0.94   Sortino: 1.41   Calmar: 0.65
Worst streak  : 6 losses in a row
Fees paid     : 612.40
```

Read them in this order:

1. **Max drawdown, and its duration.** Before anything else. Could you sit
   through it? A 15% drawdown lasting three months is very different from one
   lasting eight, and it is the *duration* that makes people abandon working
   systems.
2. **Profit factor.** Gross profit ÷ gross loss. Below 1.0 loses money. Above
   ~1.5 over a decent sample is respectable. A value near the 999 sentinel means
   there were no losing trades at all — which in a backtest is evidence of a bug
   far more often than of an edge.
3. **Expectancy in R.** Average profit per unit of risk. This is the number that
   survives changes in account size.
4. **Win rate together with avg win/loss.** Neither means anything alone. This
   strategy targets a *low* win rate with a high win/loss ratio: it is designed
   to be wrong often and small, right occasionally and large.
5. **Worst losing streak.** You will experience this. Multiply it by your risk
   per trade and decide now whether you would still be trading afterwards.
6. **Fees paid.** Compare against total profit. On a 15m timeframe fees are
   typically ~33% of the amount risked per trade — often the difference between
   a marginal edge and none.
7. **Trade count.** Under ~30 trades, none of the above is statistically
   meaningful.

### Why setups were skipped

```
Top reasons setups were skipped:
    12,460  ADX # < # (ranging market)
     4,517  volume #x average < #x
     2,801  only #/# conditions aligned
```

This is the most useful diagnostic in the report. If one filter rejects
almost everything, it is doing all the work and the rest of the strategy is
decorative. If nothing is rejected, the filters are not filtering.

---

## Walk-forward optimisation

A single backtest tells you what parameters *would have* worked. That is not
the question. The question is whether parameters chosen using only past data go
on to work on data that had not happened yet — which is the only situation the
bot will ever be in.

```bash
btcbot optimize --years 3 --train-days 270 --test-days 90
btcbot optimize --anchored -o artifacts/walkforward.json
```

For each fold it optimises on an in-sample window, applies the winner
**unchanged** to the out-of-sample window that follows, then rolls forward.

```
 #  train                    test                       IS CAGR  OOS CAGR  OOS trades
 1  2020-09-13..2021-06-10   2021-06-10..2021-09-08       -4.8%     -8.9%           6
 2  2020-12-12..2021-09-08   2021-09-08..2021-12-07      -11.7%     -0.8%           4
 ...
 5  2021-09-08..2022-06-05   2022-06-05..2022-09-03       -4.8%     28.5%          20
 6  2021-12-07..2022-09-03   2022-09-03..2022-12-02        5.3%      4.9%          18
 ...

Walk-forward efficiency: n/a -- only 1 window(s) had a positive in-sample CAGR
(need 3). When the strategy loses money in-sample too, the ratio is not informative.
```

That "n/a" is deliberate. The ratio of two negative CAGRs is positive, so a
strategy that lost money in *both* periods would otherwise report a flattering
efficiency near 1.0. Windows with a negative in-sample CAGR are excluded, and
the metric is withheld entirely below three qualifying windows.

**Only the out-of-sample figures carry information.** The in-sample numbers are
shown so the *gap* is visible, and that gap is the single most useful number in
the whole analysis.

| Efficiency | Interpretation |
|---|---|
| > 0.7 | Parameters are probably picking up something structural |
| 0.5 – 0.7 | Plausible, but treat the edge as small |
| < 0.5 | **Substantially overfitted** — the optimiser fitted noise |

Also check **parameter stability**, which the report prints. A parameter that
lands on a different value every window is being fitted to noise; one that keeps
choosing the same value more likely reflects something real about the market.

The default grid is deliberately tiny (three parameters, three values each).
Every extra dimension multiplies the search *and* the chance of finding a
combination that looked good purely by luck.

---

## The sample backtest in this repository

```bash
python scripts/run_sample_backtest.py          # uses real data when reachable
```

### Important: the shipped results are synthetic

The environment this project was built in has **no network route to
`data.binance.vision` or `api.binance.com`** (egress blocked by policy), so
three years of real BTC/USDT klines could not be downloaded. The committed
sample run therefore uses the **synthetic generator**.

**What that result demonstrates:** the full pipeline runs end to end over
105,192 bars of 15-minute data — multi-timeframe aggregation, indicators,
filters, confluence scoring, sizing, stop management, the trade journal, and the
performance report. It also shows the circuit breakers firing correctly.

**What it does not demonstrate:** anything at all about edge.

The generator is a regime-switching random walk with GARCH volatility
clustering. A trend-following strategy has **no edge on a random walk by
construction** — the expected outcome is to lose approximately the trading
costs, which is what happens.

### Synthetic run (3 years of 15m bars, seed 1)

Reproduce with `python scripts/run_sample_backtest.py --synthetic --years 3`:

```
Equity        : 10,000.00 -> 8,548.71 (-14.51%)
CAGR          : -5.09%
Trades        : 111 (3.1/month, 2.9% time in market)
Win rate      : 31.5% (35W / 76L / 0BE)
Profit factor : 0.66
Expectancy    : -13.07 per trade (-0.18R)
Avg win/loss  : 81.56 / -56.65 (ratio 1.44)
Max drawdown  : 15.52% (1,570.92, 1057 days)
Sharpe        : -1.10   Sortino: -0.18   Calmar: -0.33
Worst streak  : 7 losses in a row
Fees paid     : 967.13

Top reasons setups were skipped:
     8,004  ADX # < # (ranging market)
     3,352  volume #x average < #x
     2,328  risk: halted
     2,070  only #/# conditions aligned
     1,877  #:# UTC is a configured low-liquidity hour
       513  reward:risk # below minimum #
       133  risk: loss_streak
```

Two things in that output are worth reading carefully, because they are the
parts that *do* carry information.

**The kill switch fired.** Drawdown reached 15.52% about eight months in and
the bot halted, blocking the remaining 2,328 otherwise-eligible setups. That is
the risk system working exactly as designed: it recognised sustained losses and
stopped, rather than grinding the account down for another two years.

**Fees were 967 against 1,451 of total loss** — roughly two-thirds of the
damage. On a random walk the strategy's directional bets are a coin flip, so
what remains is the cost of trading. This is the clearest possible illustration
of why the fee-to-risk ratio on a 15m timeframe matters so much.

### Positive control

To show the engine *can* capture a trend when one exists, the same code on a
cleanly trending synthetic series:

```
Win rate      : 75.8% (135W / 43L)
Profit factor : 4.52
Expectancy    : +0.86R per trade
Max drawdown  : 3.23%
```

Together these two runs establish what a synthetic test can establish: the
machinery is correct, it profits when a trend exists, and it stops itself when
losses accumulate. **Neither is evidence about real BTC.**

### Walk-forward on the same synthetic data

`btcbot optimize --synthetic --years 3` produces nine folds. Two things in it
are worth noting as illustrations of how to read this output:

```
Combined OUT-OF-SAMPLE performance:
Equity        : 10,000.00 -> 8,964.10 (-10.36%)
Trades        : 115 (4.3/month, 4.4% time in market)
Win rate      : 31.3%   Profit factor: 0.75
Max drawdown  : 12.29% (453 days)
Fees paid     : 981.78

Parameter stability across windows:
  min_conditions       [6, 7, 7, 7, 7, 7, 7, 6, 5]           (most common: 7)
  atr_stop_multiplier  [1.8, 2.2, 1.8, 2.2, 2.2, 2.2, ...]   (most common: 2.2)
  min_adx              [26.0, 26.0, 26.0, 26.0, ...]         (most common: 26.0)
```

**The optimiser always picked the most selective settings available.** On every
one of the nine windows it chose the highest `min_adx` in the grid, and it
mostly chose the highest `min_conditions`. On data with no edge, the best
available parameter set is the one that trades least — which is exactly what a
sensible optimiser should conclude, and a good sign the objective function is
not being gamed by noise.

**`min_adx` was perfectly stable; `min_conditions` was not.** That contrast is
the kind of signal to look for on real data: a parameter that lands on the same
value every window is more likely to reflect something structural than one that
wanders.

### Getting a real result

On any machine with Binance access:

```bash
btcbot data download --years 3
btcbot backtest --years 3 -o artifacts/real_backtest.json
btcbot optimize --years 3 -o artifacts/real_walkforward.json
```

Make sure the window includes **2022**. A strategy that has only ever seen a
bull market has not been tested.

---

## Avoiding self-deception

The failure mode here is not writing bad code. It is running twenty variants,
picking the best-looking one, and mistaking selection for discovery.

- **Change one thing at a time**, and decide in advance what result would make
  you reject the change.
- **Include a bear market.** 2022 is the minimum bar.
- **Judge on out-of-sample results only.**
- **Do not tune fees or slippage downward** to make a result work. If the edge
  only exists at 0.05% fees and you pay 0.1%, there is no edge.
- **Be suspicious of very good results.** A Sharpe above 3 or a profit factor
  above 3 on a simple strategy usually means a look-ahead bug, not a discovery.
  The test suite's `test_view_only_uses_bars_up_to_the_index` exists for exactly
  this reason — but it can only catch leaks in code it covers.
- **Under 30 trades, conclude nothing.**

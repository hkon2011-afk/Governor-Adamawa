# Risk disclaimer

**Read this before running the bot with real money.**

---

## The short version

You can lose everything you put in. This software offers no guarantee — express
or implied — that it will be profitable. It was built to manage risk carefully;
managing risk carefully is not the same as making money.

Do not trade with money you need.

---

## What this software is not

- **Not financial advice.** Nothing here is a recommendation to buy or sell
  anything. If you need advice, speak to a licensed professional.
- **Not a guaranteed system.** No trading strategy wins consistently. Any
  system, including this one, can and will have losing months and losing years.
- **Not audited.** It has 277 automated tests and careful review, and it is
  still software written by people. It may contain bugs that lose money.
- **Not maintained on your behalf.** Markets, exchange APIs and fee structures
  change. Code that worked last year may not work today.

---

## Specific risks

### Market risk

BTC routinely moves 10%+ in a day and has drawn down more than 70% from its
highs in past cycles. A trend-following strategy is fully exposed to that.

### Strategy risk

This system follows trends. **It loses money in ranging markets** — that is
structural, not a bug. Its characteristic bad period is an extended stretch
where the market keeps almost-trending: setups qualify, price reverses, and a
series of small losses accumulates.

It is long-only by default, so it does not profit from downtrends. It sits them
out.

### Sample-size risk

At 1–5 trades a month, a hundred trades takes roughly two years. Until then,
**noise dominates**. A profitable first quarter is not evidence the strategy
works, and a losing one is not evidence it does not. This is the risk people
most consistently underestimate, and it is why position sizing matters more
than the strategy.

### Execution risk

- **Slippage.** Market orders fill at whatever the book offers. In a fast move,
  worse than modelled.
- **Gaps.** Crypto trades 24/7, but it still jumps. A flash crash can trade
  straight through your stop; **the realised loss can exceed the intended
  risk**, and the position sizing cannot prevent that.
- **Exchange outages.** Binance has halted trading during volatility. You may
  be unable to exit when you most want to.
- **Rejected orders.** Filters, balance, and rate limits can all block a fill.

### Technical risk

- **Bugs.** Including in this software.
- **Connectivity.** A VPS network failure while holding a position. The
  exchange-side stop is the mitigation, and it is not a guarantee — a stop-limit
  order can fail to fill in a violent move.
- **API changes.** Binance can change or deprecate endpoints.
- **Key compromise.** A leaked API key can be used to trade your account. This
  is why withdrawals must be disabled and the key IP-restricted.

### Counterparty risk

Funds on an exchange are not yours in the way funds in a bank are. Exchanges
have been hacked, have frozen withdrawals, have restricted users by
jurisdiction, and have failed outright. **Do not keep more on the exchange than
the strategy needs.**

### Regulatory and tax risk

Crypto rules differ by country and change. Automated trading may be restricted
where you live. **Every closed trade is likely a taxable event.** The journal
exports full trade history — use it, and speak to an accountant.

---

## About the backtests

Backtest results in this repository, and any you produce yourself, **overstate
what live trading will do**. The backtester is built to be pessimistic where it
can be, and it still cannot model:

- order-book depth or market impact (your order moves the price);
- partial fills and queue position;
- exchange outages, halts and delistings;
- changing fee tiers;
- the psychological reality of watching a real drawdown.

It also cannot escape two deeper problems:

**Survivorship and hindsight.** The parameters were chosen by someone who
already knows what BTC did. That knowledge leaks into a strategy design in ways
no amount of careful coding removes.

**Overfitting.** Any strategy can be tuned until its backtest looks excellent.
This is why the walk-forward tooling exists and why in-sample results are
reported separately from out-of-sample ones — but the tooling only helps if you
actually look at the out-of-sample number and believe it over the one you like.

**The results shipped in this repository were generated from synthetic data**,
because the build environment had no network access to Binance. They demonstrate
that the code runs and that the risk controls fire. They are not, and are not
presented as, evidence of edge. See [backtesting.md](backtesting.md).

---

## Risk controls, and their limits

The bot enforces:

| Control | Default |
|---|---|
| Risk per trade | 0.5–1% of equity |
| Daily loss limit | 2% |
| Consecutive-loss pause | 3 trades |
| Max drawdown kill switch | 15% |
| Stops | Always present, never widened |
| Averaging down | Blocked at code level |

**None of these guarantee anything.** A gap can jump a stop. A bug can bypass a
check. An exchange outage can prevent an exit. They reduce the probability and
size of bad outcomes; they do not eliminate them.

---

## Before you use real money

1. **Backtest on real data** across at least 3 years, including 2022's bear
   market. A strategy that has only seen a bull market has not been tested.
2. **Walk-forward.** In-sample results tell you nothing.
3. **Paper trade for at least a month** and read the trade journal — not the
   P&L line. Look at *why* it entered and exited.
4. **Start with an amount whose total loss would not affect you.**
5. **Increase size only after months of live results.**

---

## Your responsibility

By using this software you accept that:

- you are solely responsible for every trade it places;
- you have read and understood these risks;
- you have tested it yourself and are not relying on anyone else's results;
- you will not risk money you cannot afford to lose;
- the authors and contributors are not liable for any loss.

The software is provided **"as is", without warranty of any kind**, express or
implied, including but not limited to merchantability, fitness for a particular
purpose and non-infringement. In no event shall the authors be liable for any
claim, damages or other liability arising from the software or its use.

---

## If you are new to this

The most common way people lose money with a trading bot is not a bad strategy.
It is **position sizing**: risking too much per trade, so that an ordinary
losing streak — which every strategy has — becomes unrecoverable.

The defaults here are conservative on purpose. Resist the urge to raise them
because the returns look small. Small and survivable compounds; large and
ruinous does not.

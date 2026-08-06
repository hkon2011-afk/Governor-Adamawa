# Strategy

## The premise

BTC trends, and it chops. Trend-following works in the first regime and bleeds
in the second. Most of a trend system's job is therefore not finding entries —
it is **declining to trade** the rest of the time.

This strategy is built around that. It takes long setups only when a
higher-timeframe trend is established, momentum confirms on the entry
timeframe, volume participates, and price is at a structural level that offers
a defined place to be wrong. Everything else is skipped.

Expect roughly **1–5 trades per month** at default settings. That is the design
working, not a malfunction.

---

## Decision flow

Every closed entry-timeframe bar passes through three stages. Any stage can
reject.

```
closed 15m bar
      │
      ▼
┌──────────────────────────────────────────────┐
│  STAGE 1 — MANDATORY GATES (vetoes)          │
│  4H/1H agreement · ADX · volume · ATR band   │  ──► reject
│  ATR spike · spread · session · news         │
└──────────────────────────────────────────────┘
      │ all pass
      ▼
┌──────────────────────────────────────────────┐
│  STAGE 2 — CONFLUENCE SCORE                  │
│  10 independent conditions; need ≥ 5         │  ──► reject
└──────────────────────────────────────────────┘
      │ score met
      ▼
┌──────────────────────────────────────────────┐
│  STAGE 3 — TRADE CONSTRUCTION                │
│  ATR/structure stop · TP ladder · R:R ≥ 2    │  ──► reject
└──────────────────────────────────────────────┘
      │
      ▼
  risk manager → position sizing → order
```

### Why gates *and* a score

They answer different questions.

A **gate** encodes *"this system has no edge here at all"* — a dead tape, a
liquidation cascade, thirty seconds before CPI. A **score** encodes *"how much
evidence supports this particular entry"*.

If they were merged into one weighted total, a strong momentum reading could
outvote the news filter and talk the bot into trading a macro print. Keeping
them separate means a veto is a veto.

---

## Stage 1 — mandatory gates

| Gate | Rejects when | Rationale |
|---|---|---|
| **Trend alignment** | 4H and 1H disagree, or either is neutral | Trading against the higher timeframe is trading against the dominant flow |
| **Trend strength** | 1H ADX < 20 | Below this the market is ranging; a trend entry is a coin flip with fees |
| **Volume floor** | volume < 0.7× its 20-bar average | Thin tape means slippage and false breaks |
| **Volatility band** | ATR outside 0.15%–5% of price | Too low: the stop sits inside noise. Too high: sizing collapses and gap risk explodes |
| **Volatility spike** | ATR ≥ 2.5× its 100-bar average | Prices during a shock move are not the prices you get filled at |
| **Spread** | top-of-book spread > 6 bps | A wide book eats the edge before the trade starts |
| **Session** | a configured low-liquidity UTC hour | Overnight books are shallow and gappy |
| **News** | inside the blackout window | No edge around a macro print; stops slip through the gap |

Trend classification requires **three things to agree** on a timeframe: price
versus the slow EMA, the fast EMA versus the slow EMA, and the fast EMA's
slope. Demanding all three is what keeps the bot out of the whipsaw zone where
the EMAs have crossed but price is still chopping across them.

---

## Stage 2 — the ten conditions

At least `STRATEGY_MIN_CONDITIONS` (default 5) must pass. Each is recorded on
the signal and stored with the trade, so every entry is auditable months later
and you can ask *"which conditions were present in my winners?"*.

### 1. `ema_alignment`
`close > EMA50 > EMA200` on the entry timeframe. The local structure agrees
with the higher-timeframe direction.

### 2. `rsi_zone`
RSI between 45 and 68 **and rising**. The upper bound matters as much as the
lower one: buying RSI 80 in an uptrend is buying the part of the move that mean-reverts.

### 3. `macd_momentum`
MACD above its signal line with an **expanding** histogram. A shrinking
histogram above the signal line means momentum is already fading.

### 4. `volume_surge`
Volume ≥ 1.2× its 20-bar average. A move without participation is a move
without conviction.

### 5. `pullback_quality`
Price within 2 ATR of the fast EMA. This is the anti-chasing condition: entries
far above the EMA have a worse reward:risk because the stop must be further
away and the target has already been partly consumed.

### 6. `support_confluence`
A tested support level within 1 ATR below. Gives the stop somewhere to hide
behind and puts the entry where buyers have previously defended.

Levels come from **confirmed swing pivots** clustered by proximity — not round
numbers, not drawn lines. A pivot only counts once `swing_lookback` bars have
printed on both sides, so no trade is ever taken against a level that had not
yet formed. (This is the repainting trap that makes many backtests look better
than the live system ever does.)

### 7. `vwap_position`
Price above session VWAP — the day's average buyer is in profit. Optional.

### 8. `bollinger_room`
Price below the upper band. Room left before the statistical stretch. Optional.

### 9. `candle_confirmation`
The signal bar itself is bullish and closed in the top 40% of its range. Weak
closes on a "good" setup usually mean sellers are already there.

### 10. `market_structure`
Confirmed higher highs *and* higher lows. Mixed structure returns `None` and
fails the condition — deliberately treated as "no" rather than as a weak "yes".

Short entries mirror all ten exactly and are disabled by default.

---

## Stage 3 — building the trade

### Stop placement

Two candidates are computed, and the **wider** wins:

- **ATR stop** — `entry − 1.8 × ATR`. Scales with current volatility, so the
  same setup gets a wider stop in a wild market and a tighter one in a quiet one.
- **Structure stop** — just beyond the last confirmed swing low, plus a 0.25
  ATR buffer. This is the price that would actually invalidate the trade idea.
  The buffer matters: stops sitting exactly on an obvious swing low get hunted.

Taking the wider one keeps the stop out of obvious noise — but only up to 1.5×
the ATR distance. Beyond that the swing is too far away to size a sane
position, and the ATR stop is used instead.

### Take-profit ladder

Half the position at **1.5R**, the rest at **3R**.

The final leg is then **capped at genuine overhead structure**: if a level that
has been tested at least twice sits between entry and target, the target moves
to just short of it. A mechanical 3R target sitting beyond a heavily-defended
resistance is a target that rarely fills; capping converts a theoretical 3R
into an achievable one.

Only well-tested levels at least 1R away qualify. A single-touch level, or one
sitting very close to entry, is noise the move is about to trade through —
capping there would reject good setups for no reason.

### The reward:risk floor

If the resulting R:R is below `RISK_MIN_REWARD_RISK` (default 2.0), the setup is
**discarded** — however many conditions passed. Enforced twice, in the strategy
and again in the risk manager, because a protective limit is worth having on
both sides of an interface.

---

## Managing an open trade

| Stage | Trigger | Action |
|---|---|---|
| Break-even | +1.0R | Stop moves to entry + 0.05R (covers round-trip fees) |
| Trailing | +1.5R | Stop trails 2 ATR behind the **best price seen**, not the last close |
| Partial exit | 1.5R touched | Close half |
| Time stop | 200 bars | A setup that has not worked is no longer the setup that was entered |
| Trend invalidation | 4H flips against the position | Exit at market |

Trailing anchors to the high-water mark rather than the current close, so a
sharp reversal gives back a *bounded* amount of open profit.

Only the **higher timeframe** triggers an invalidation exit. Reacting to every
15-minute wobble would defeat the point of a higher-timeframe system, but
holding a long after the 4H has turned bearish means holding a position the
strategy would never open.

---

## Invariants

Enforced in code as exceptions, not conventions:

- **A stop may only ever move toward price.** `tighten_stop()` cannot express a
  widening — every stop change routes through it, so loosening one is
  impossible rather than merely discouraged.
- **Never average down.** Adding to a losing position raises `GuardViolation`.
  Scaling into profit is fine; scaling into a loss is how accounts end.
- **Never hold an unprotected position.** If the protective stop cannot be
  placed after a fill, the position is closed immediately.
- **Size is re-validated after the fill**, against the actual filled price.

---

## What this strategy is bad at

Stated so you can recognise it when it happens, rather than discovering it
through drawdown.

- **Extended chop.** Its worst case is a market that keeps almost-trending: ADX
  hovers near the threshold, setups qualify, and price reverses. A series of
  small losses.
- **V-shaped reversals.** By the time the 4H confirms, the easy part is gone.
- **Bear markets.** Long-only by default, so it sits them out — safe, but flat.
- **Sample size.** At 1–5 trades a month, a hundred trades takes two years.
  Until then, noise dominates and any conclusion is provisional.
- **Fees on 15m.** A ~0.6% stop against a ~0.2% round-trip cost means costs are
  roughly a third of the amount risked. Higher timeframes improve this a lot;
  it is the most promising structural change available.

---

## Modifying it responsibly

1. Change **one** thing.
2. Backtest on **real** data over at least 3 years.
3. Run a **walk-forward** — in-sample results prove nothing.
4. Check the **out-of-sample efficiency** (see [backtesting.md](backtesting.md)).
   Below ~0.5 you have fitted noise.
5. Paper trade for **at least a month**.
6. Only then consider live, at reduced size.

The fastest way to destroy this system is to tune it until the backtest looks
good. Every parameter you add multiplies the chance of finding a combination
that worked by luck.

# Configuration

All settings come from environment variables, usually via `.env`. Nothing in
the codebase reads `os.environ` directly, so configuration is testable and
`btcbot config` always shows exactly what the bot will use.

**Validation happens at startup.** An invalid combination — a take-profit
ladder that does not sum to 1.0, `ema_fast` longer than `ema_slow`, a final
target below your minimum reward:risk — is a hard failure before any order is
placed, not a surprise at runtime.

```bash
btcbot config          # effective settings; never prints secret values
```

---

## The four settings that matter most

If you change nothing else, understand these.

| Setting | Default | Why it matters |
|---|---|---|
| `MODE` | `paper` | `live` sends real orders. Paper uses real data and fake fills. |
| `RISK_RISK_PER_TRADE_PCT` | `0.0075` | Sets how fast you can lose. See the sizing note below. |
| `RISK_MAX_DAILY_LOSS_PCT` | `0.02` | Caps a bad day. Bounds the damage from a broken regime. |
| `STRATEGY_MIN_CONDITIONS` | `5` | Selectivity. Higher = fewer, better setups. |

---

## Position sizing — read this before changing risk

The bot sizes so that a stop-out costs exactly the risk budget:

```
quantity = (equity × risk_per_trade_pct) / |entry − stop|
```

Two caps then apply, and **whichever binds is recorded** in the trade journal
(`SizingResult.capped_by`) so you can always see why a position was smaller
than the model asked for.

### The spot leverage constraint

Rearranging the formula gives the notional required:

```
required_notional = equity × risk_per_trade_pct / stop_distance_pct
```

A 1.8-ATR stop on a 15-minute BTC chart is roughly **0.6% of price**. Risking
0.75% of equity therefore implies a notional of about **125% of equity** —
impossible on a spot account. `RISK_MAX_POSITION_PCT` then binds, and:

```
effective_risk = min(risk_per_trade_pct, max_position_pct × stop_distance_pct)
```

At the 0.95 default that is ~0.57%, comfortably inside the mandated 0.5–1%
band.

**Lowering `RISK_MAX_POSITION_PCT` does not make you safer in the way it looks
like it should.** It shrinks the risk per trade while leaving the fixed
per-round-trip fee untouched, so fees consume a larger fraction of every trade.
Setting it to 0.35, for example, cuts effective risk to ~0.21% while the ~0.2%
round-trip cost stays put — costs then approach the size of the risk itself.

Raising it concentrates more of the balance in a single position, increasing
exposure to a flash crash that jumps the stop.

---

## Risk settings

```ini
RISK_RISK_PER_TRADE_PCT=0.0075     # 0.1%-1.0% enforced by validation
RISK_MAX_POSITION_PCT=0.95
RISK_MAX_DAILY_LOSS_PCT=0.02
RISK_MAX_CONSECUTIVE_LOSSES=3
RISK_LOSS_STREAK_COOLDOWN_HOURS=12
RISK_MAX_OPEN_POSITIONS=1
RISK_MAX_TRADES_PER_DAY=3
RISK_MAX_DRAWDOWN_PCT=0.15
```

**`RISK_MAX_DRAWDOWN_PCT` is a kill switch, not a pause.** It does not
self-clear, and `resume()` deliberately refuses to lift it. If the account is
down 15% from its peak, the assumption that the strategy is working no longer
holds, and that is a judgement for a person to make.

**`RISK_LOSS_STREAK_COOLDOWN_HOURS`** pauses after N consecutive losses and
then resets the counter when the cooldown expires. (Without that reset the bot
would lock itself out permanently — the counter is otherwise only cleared by a
winning trade, and it cannot win a trade it is not allowed to take.)

### Stops and targets

```ini
RISK_ATR_STOP_MULTIPLIER=1.8
RISK_MIN_REWARD_RISK=2.0
RISK_TAKE_PROFIT_R_MULTIPLES=[1.5,3.0]
RISK_TAKE_PROFIT_FRACTIONS=[0.5,0.5]     # must sum to 1.0
RISK_BREAKEVEN_TRIGGER_R=1.0
RISK_TRAILING_TRIGGER_R=1.5
RISK_TRAILING_ATR_MULTIPLIER=2.0
RISK_MAX_BARS_IN_TRADE=200
```

Constraints enforced at startup:

- fractions sum to exactly 1.0;
- R multiples ascend;
- the final R multiple is at least `RISK_MIN_REWARD_RISK`;
- `trailing_trigger_r ≥ breakeven_trigger_r`.

**Tuning intuition.** A tighter `ATR_STOP_MULTIPLIER` gives a larger position
and a higher stop-out rate; a wider one gives a smaller position and more room.
It does not change the money risked — only the odds and the payoff shape.
Below ~1.2 the stop starts living inside normal 15m noise.

---

## Strategy settings

### Timeframes

```ini
STRATEGY_HTF_TREND=4h      # sets direction
STRATEGY_MTF_TREND=1h      # must agree
STRATEGY_ENTRY_TF=15m      # executes (5m also supported)
```

Dropping to `5m` roughly triples trade frequency and roughly triples the fee
drag relative to the ATR stop. It is the wrong direction for a system built
around capital preservation. Moving *up* to a `1h` entry (with `1d`/`4h` trend)
improves the cost ratio substantially and is the single most promising change
available.

### Selectivity

```ini
STRATEGY_MIN_CONDITIONS=5        # of 10 scored conditions
STRATEGY_MIN_ADX=20              # trend-strength floor
STRATEGY_VOLUME_SURGE_RATIO=1.2
STRATEGY_PULLBACK_ATR_MAX=2.0
STRATEGY_SR_PROXIMITY_ATR=1.0
```

`MIN_CONDITIONS` is the main selectivity dial. It is clamped to the number of
*enabled* conditions, so disabling VWAP and Bollinger reduces the ceiling from
10 to 8 and the bot logs the clamp rather than silently never trading.

`MIN_ADX` is the most powerful single filter — it typically rejects around half
of all otherwise-eligible bars. Raising it to 25 makes the bot considerably
more selective; lowering it below ~18 means trading chop.

### Market filters

```ini
STRATEGY_MIN_VOLUME_RATIO=0.7
STRATEGY_MIN_ATR_PCT=0.0015      # 0.15% -- below this, stops sit inside noise
STRATEGY_MAX_ATR_PCT=0.05        # 5%    -- above this, sizing collapses
STRATEGY_ATR_SPIKE_RATIO=2.5
STRATEGY_MAX_SPREAD_PCT=0.0006
```

### Session and news

```ini
STRATEGY_AVOID_LOW_LIQUIDITY_HOURS=true
STRATEGY_LOW_LIQUIDITY_HOURS_UTC=[22,23,0,1,2]

STRATEGY_NEWS_BLACKOUT_MINUTES_BEFORE=30
STRATEGY_NEWS_BLACKOUT_MINUTES_AFTER=15
STRATEGY_NEWS_TIMES_UTC=["2026-01-13T13:30:00Z","2026-01-28T19:00:00Z"]
```

The news list is maintained by hand. Add CPI, FOMC, NFP and any scheduled
event you expect to move the tape. The bot has no edge in the seconds around a
macro print and stops routinely slip through the resulting gap; sitting out is
free. An unparseable entry is skipped with a warning rather than crashing the
bot mid-session.

### Shorts

```ini
STRATEGY_ALLOW_SHORTS=false
```

**Leave this false on a spot account.** Spot cannot sell what it does not hold;
enabling it there produces rejected orders, not short positions. The short code
path is fully implemented and tested for margin/futures deployments.

---

## Execution costs

```ini
EXEC_TAKER_FEE=0.001         # Binance spot standard: 0.1%
EXEC_MAKER_FEE=0.001
EXEC_SLIPPAGE_BPS=2.0
EXEC_USE_EXCHANGE_STOP_ORDERS=true
EXEC_STOP_LIMIT_OFFSET_BPS=15.0
```

**Never set fees lower than you actually pay.** Backtest results scale directly
with this number, and an optimistic fee assumption is the easiest way to
manufacture an edge that does not exist. If you hold BNB or have a VIP tier,
use your real effective rate.

`EXEC_USE_EXCHANGE_STOP_ORDERS=true` places a real resting stop on Binance in
addition to the local one, so a crash, reboot or network loss cannot leave a
position unprotected. Strongly recommended.

`EXEC_STOP_LIMIT_OFFSET_BPS` is how far below the trigger the protective limit
sits. Set it to zero and the stop becomes a limit order *at* the trigger, which
in a fast move simply does not fill — the exact scenario stops exist for.

---

## Database

```ini
DB_URL=sqlite+aiosqlite:///data/btcbot.db
# DB_URL=postgresql+asyncpg://btcbot:password@localhost:5432/btcbot
```

SQLite is the default and needs no setup. Use PostgreSQL if you want the
dashboard on a different host, or plan to run several bots against one journal.

Write failures never stop trading: losing a journal row is bad, but refusing to
place a stop-loss because the disk is full is far worse. Reads *do* raise, so
the dashboard shows a failure rather than silently rendering an empty history.

---

## Telegram

```ini
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
TELEGRAM_CHAT_ID=987654321
```

1. Message `@BotFather`, send `/newbot`, copy the token.
2. Message your new bot, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` to find your chat id.

Alerts are queued and delivered by a background worker, so a slow Telegram API
call cannot delay an order. The queue is bounded — under sustained failure old
messages are dropped rather than growing memory without limit. Risk alerts
(daily-loss halt, loss-streak pause, kill switch) bypass the per-category
toggles, because those are exactly the moments a human needs to know.

---

## Dashboard

```ini
DASHBOARD_HOST=127.0.0.1
DASHBOARD_PORT=8000
DASHBOARD_REFRESH_SECONDS=10
```

**The dashboard has no authentication.** Keep it on loopback and use an SSH
tunnel. The CLI prints a warning if you bind it anywhere else.

---

## Overriding without editing `.env`

Environment variables win over the file:

```bash
STRATEGY_MIN_CONDITIONS=7 RISK_MAX_TRADES_PER_DAY=1 btcbot backtest --years 3
```

Point at a different file entirely:

```bash
BTCBOT_ENV_FILE=.env.conservative btcbot run --mode paper
```

This is the clean way to keep separate paper and live profiles on one machine.

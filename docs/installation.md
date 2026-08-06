# Installation

## Requirements

| | |
|---|---|
| Python | 3.12 or newer (uses `StrEnum`, PEP 604 unions, `datetime.UTC`) |
| OS | Linux, macOS, or Windows (WSL2 recommended on Windows) |
| RAM | 512 MB minimum, 1 GB comfortable |
| Disk | ~200 MB for the environment, ~10 MB per year of 15m klines |
| Network | Outbound HTTPS/WSS to `api.binance.com` and `stream.binance.com` |

No C toolchain and no TA-Lib. Indicators are implemented in numpy inside this
package precisely so that installation is a single `pip install`.

---

## 1. Get the code

```bash
git clone https://github.com/hkon2011-afk/governor-adamawa.git
cd governor-adamawa
```

## 2. Create a virtual environment

```bash
python3.12 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
python -V                          # confirm 3.12+
```

## 3. Install

```bash
pip install --upgrade pip
pip install -e ".[dev]"            # editable install with test tooling
```

Runtime only (for a server):

```bash
pip install -r requirements.txt
pip install .
```

PostgreSQL support is optional:

```bash
pip install ".[postgres]"
```

## 4. Configure

```bash
cp .env.example .env
chmod 600 .env                     # keys must not be world-readable
```

Edit `.env`. **You do not need API keys for backtesting or paper trading** —
market data comes from public endpoints. Keys are only required for `--mode live`.

## 5. Verify

```bash
btcbot version
btcbot config                      # effective settings; prints no secrets
pytest -q                          # expect 277 passed
```

A quick end-to-end check that needs no network at all:

```bash
btcbot backtest --synthetic --years 1
```

---

## Getting Binance API keys

Only needed for live trading.

1. Go to **Binance → API Management** and create a key.
2. Set permissions:
   - ✅ **Enable Spot & Margin Trading**
   - ❌ **Disable Withdrawals** — the bot never withdraws, and a key that
     cannot withdraw cannot drain your account if it leaks.
   - ❌ Disable Futures unless you have deliberately enabled shorting.
3. **Restrict access to your VPS's IP address.** This is the single most
   effective control available; an unrestricted key is a bearer token for your
   balance.
4. Paste into `.env` as `BINANCE_API_KEY` / `BINANCE_API_SECRET`.

### Test on testnet first

Free keys with fake money: <https://testnet.binance.vision/>

```bash
BINANCE_TESTNET=true
```

Testnet has thin, unrealistic liquidity, so treat it as a plumbing test — it
proves your keys, permissions and order flow work. It tells you nothing about
strategy performance. Use `--mode paper` against mainnet data for that.

---

## Historical data

```bash
btcbot data download --years 3        # BTCUSDT 15m, ~8 MB
btcbot data info                      # range, gap and duplicate report
```

Data comes from `data.binance.vision` (monthly ZIP archives — a handful of
requests instead of tens of thousands) and is topped up from the REST API for
the current month. It is cached at `data/BTCUSDT_15m.csv`.

Gaps are reported, never filled. An interpolated bar would create trading
opportunities that never existed.

If the download fails, the cause is almost always network policy: a corporate
proxy, a firewall, or a region where Binance is blocked. The error message says
which host was unreachable.

---

## Docker

```bash
cd docker
cp ../.env.example ../.env      # edit it first
docker compose up -d
docker compose logs -f btcbot
```

See [deployment.md](deployment.md) for production use.

---

## Troubleshooting

**`btcbot: command not found`** — the virtualenv is not active. `source .venv/bin/activate`.

**`ModuleNotFoundError: btcbot`** — install it: `pip install -e .`.

**`mode=live requires BINANCE_API_KEY...`** — working as intended. Live mode
refuses to start without credentials, so you can never believe you are live
while trading blind.

**`InsufficientData: need N candles`** — a 200-period EMA on the 4H timeframe
needs 200 four-hour bars, which is ~3,200 fifteen-minute bars (about 33 days).
Download more history, or let a live bot warm up.

**`Timestamp for this request is outside of the recvWindow`** — the machine
clock has drifted. The client corrects for measured offset automatically, but
fix the underlying cause: `sudo timedatectl set-ntp true`.

**Rate limited (HTTP 429)** — the client self-throttles on request weight and
backs off. Persistent 429s usually mean another process is sharing the key.

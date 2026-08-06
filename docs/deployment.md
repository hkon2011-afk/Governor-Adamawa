# Deployment

Two supported paths: **Docker Compose** (recommended) and **systemd** on a bare
VPS. Both give automatic restart after a crash.

---

## Before you deploy anything

A checklist that is genuinely worth working through, in order:

- [ ] Backtested on **real** 3-year data, not synthetic
- [ ] Walk-forward run, out-of-sample efficiency above ~0.5
- [ ] Paper traded for **at least one month** and reviewed the trade journal
- [ ] Read [risk_disclaimer.md](risk_disclaimer.md) in full
- [ ] API key has **withdrawals disabled** and is **IP-restricted**
- [ ] Funded with an amount you are genuinely prepared to lose entirely
- [ ] Telegram alerts working — verified by seeing a real message
- [ ] You know how to stop the bot and flatten manually, from your phone

---

## Server sizing

| | |
|---|---|
| CPU | 1 vCPU is plenty (the bot is I/O-bound) |
| RAM | 1 GB |
| Disk | 20 GB |
| Location | Close to Binance's endpoints. AWS **ap-northeast-1 (Tokyo)** is where Binance runs; a European or US VPS adds 100–250 ms per request |
| OS | Ubuntu 22.04/24.04 LTS or Debian 12 |

Latency is not critical for a 15-minute strategy — but it does affect fill
quality on market orders, and the difference is free.

---

## Docker Compose

```bash
git clone https://github.com/hkon2011-afk/governor-adamawa.git /opt/btcbot
cd /opt/btcbot

cp .env.example .env
chmod 600 .env
nano .env                       # configure; start with MODE=paper

cd docker
docker compose up -d
docker compose logs -f btcbot
```

Operations:

```bash
docker compose ps                       # status and health
docker compose restart btcbot           # restart
docker compose down                     # stop (data persists in volumes)
docker compose pull && docker compose up -d --build   # update
```

### What the compose file does deliberately

- **`restart: unless-stopped`** plus a healthcheck gives crash recovery. If the
  container wedges without exiting, the healthcheck fails and Docker restarts it.
- **`ports: "127.0.0.1:8000:8000"`** — the loopback prefix is not cosmetic.
  Without it Docker publishes to `0.0.0.0` and **bypasses your host firewall**,
  putting an unauthenticated dashboard on the public internet. This is the
  single most common way people accidentally expose a trading dashboard.
- **Non-root user** (uid 10001) — a process holding trading keys should never
  be root.
- **`no-new-privileges`**, resource limits and log rotation are set for the
  same reason: contain the blast radius.

### PostgreSQL

```bash
echo "POSTGRES_PASSWORD=$(openssl rand -base64 32)" >> ../.env
echo "DB_URL=postgresql+asyncpg://btcbot:${POSTGRES_PASSWORD}@postgres:5432/btcbot" >> ../.env
docker compose --profile postgres up -d
```

---

## systemd (no Docker)

```bash
sudo useradd --system --create-home --home-dir /opt/btcbot --shell /usr/sbin/nologin btcbot
sudo -u btcbot git clone https://github.com/hkon2011-afk/governor-adamawa.git /opt/btcbot
cd /opt/btcbot

sudo -u btcbot python3.12 -m venv .venv
sudo -u btcbot .venv/bin/pip install -e .

sudo -u btcbot cp .env.example .env
sudo chmod 600 /opt/btcbot/.env
sudo chown btcbot:btcbot /opt/btcbot/.env
sudo -u btcbot nano /opt/btcbot/.env

sudo cp deploy/btcbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now btcbot
```

```bash
sudo systemctl status btcbot
journalctl -u btcbot -f
journalctl -u btcbot --since "1 hour ago" -p err
```

The unit sets `Restart=always` with `RestartSec=15` and a burst limit of 5
restarts per 5 minutes. The burst limit matters: without it, a crash loop would
hammer the Binance API and earn an IP ban on top of whatever the original
problem was.

It also applies systemd hardening (`ProtectSystem=strict`, `PrivateTmp`,
`NoNewPrivileges`, `MemoryDenyWriteExecute`, and a `ReadWritePaths` allowlist
covering only `data/` and `logs/`).

**Positions are deliberately left open across a restart.** The exchange-side
stop keeps protecting them, which is safer than force-selling on every deploy.

---

## Server hardening

```bash
# firewall: SSH only. The dashboard is reached through the SSH tunnel.
sudo ufw default deny incoming
sudo ufw allow OpenSSH
sudo ufw enable

# SSH: keys only
sudo sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo systemctl restart ssh

# automatic security updates
sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades

# accurate clock -- Binance rejects requests outside recvWindow
sudo timedatectl set-ntp true && timedatectl status
```

---

## API key security

The key is the only thing standing between an attacker and your balance.

1. **Disable withdrawals.** The bot never withdraws. A key that cannot withdraw
   cannot drain the account even if fully compromised. This is the single most
   valuable control here.
2. **Restrict to your VPS IP.** Binance enforces this server-side.
3. **Enable only Spot & Margin Trading.**
4. **`chmod 600 .env`**, owned by the bot user.
5. **Never commit `.env`** — it is git-ignored, and `.env.example` is the only
   env file tracked.
6. **Rotate periodically**, and immediately if a key was ever in a shell
   history, a screenshot, a paste, or a log.

The code holds keys as `SecretStr`, so they do not appear in `repr()`, in logs,
or in exception messages. They are unwrapped only inside the HMAC signing
function.

---

## Accessing the dashboard

**Do not open port 8000.** From your laptop:

```bash
ssh -L 8000:127.0.0.1:8000 user@your-vps
```

Then browse to `http://localhost:8000`. The tunnel is encrypted and
authenticated by your SSH key, which is strictly better than anything the
dashboard could do for itself.

If you truly need it exposed, put a reverse proxy in front with TLS and
authentication — and understand that the dashboard was designed assuming this
was not done.

---

## Monitoring

**Telegram** is the primary channel: trade open/close, stop and take-profit
fills, daily summaries, errors, and every circuit-breaker trip. Risk alerts
bypass the per-category toggles.

**Health endpoint** returns 503 when the engine is halted or the market-data
stream is down:

```bash
curl -fsS http://127.0.0.1:8000/api/health
```

Point an external uptime monitor at it through your tunnel or proxy — an alert
that depends on the bot being alive is not an alert.

**Logs** live in `logs/`:

| File | Contents |
|---|---|
| `btcbot.log` | Everything, rotated at 10 MB × 5 |
| `errors.log` | ERROR and above, JSON, rotated at 5 MB × 3 |
| `trades.log` | Append-only trade audit trail, never rotated |

Set `LOG_JSON=true` to ship logs to Loki, ELK or CloudWatch.

---

## Backups

The trade journal is your record of what actually happened. Back it up.

```bash
# SQLite -- use .backup, not cp: copying a live database can capture a torn write
sqlite3 /opt/btcbot/data/btcbot.db ".backup '/backup/btcbot-$(date +%F).db'"
```

```cron
0 2 * * * sqlite3 /opt/btcbot/data/btcbot.db ".backup '/backup/btcbot-$(date +\%F).db'"
```

---

## Going live

Only after the checklist at the top is genuinely complete.

```bash
# .env
MODE=live
BINANCE_TESTNET=false
```

```bash
btcbot run --mode live --yes-i-understand-the-risk
```

Start with an amount whose total loss would not affect you. Increase only after
**months** of live results — not backtest results, and not paper results.

---

## Incident response

**Stop trading right now**

```bash
docker compose stop btcbot        # or: sudo systemctl stop btcbot
```

Open positions keep their exchange-side stop. To flatten as well, sell manually
in the Binance UI and cancel the resting stop.

**The bot thinks it is flat but the exchange holds BTC**

Reconciliation logs this loudly at startup and refuses to manage the position.
Resolve it by hand in the Binance UI, then restart.

**Kill switch tripped (`HALTED_ERROR`)**

The account is 15% below its peak. This does not self-clear, and that is
intentional. Stop, review the trade journal (`btcbot report --days 90`), and
work out whether the strategy stopped working or the market changed. Restart
only after a deliberate decision.

**Suspected key compromise**

Delete the key in the Binance dashboard immediately — do not merely rotate it.
Then check open orders and balances, and restart with a fresh, IP-restricted key.

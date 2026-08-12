"""Monitoring dashboard.

Two front ends over the same :class:`~meanrev.live.trader.TraderStatus`:

* :func:`render_console` - a dependency-free terminal panel, always available
* :func:`create_app`     - a small FastAPI app serving JSON plus a self-contained
  HTML page that polls it (FastAPI is optional; the import is lazy)

The status line is deliberately blunt:

    TRADING ENABLED / REDUCED RISK / TRADING DISABLED

with the blocking reasons spelled out, because the question an operator asks at
3am is "is it trading, and if not, why not?".
"""

from __future__ import annotations

import json
from typing import Any, Callable

STATE_ICONS = {"GREEN": "\U0001F7E2", "YELLOW": "\U0001F7E1", "RED": "\U0001F534"}
STATE_LABELS = {
    "GREEN": "TRADING ENABLED",
    "YELLOW": "REDUCED RISK",
    "RED": "TRADING DISABLED",
}


def render_console(status: Any, width: int = 78) -> str:
    """Render a status snapshot as a terminal panel."""
    data = status.to_dict() if hasattr(status, "to_dict") else dict(status)
    state = data.get("state", "RED")
    icon = STATE_ICONS.get(state, "?")
    label = STATE_LABELS.get(state, state)

    line = "=" * width
    out = [
        line,
        f"{icon}  {label}    [{data.get('mode', '?').upper()} MODE]",
        line,
        f"Equity        {data.get('equity', 0):>14,.2f}   "
        f"Cash {data.get('cash', 0):>12,.2f}",
        f"Unrealised    {data.get('unrealised_pnl', 0):>+14,.2f}   "
        f"Realised {data.get('realised_pnl', 0):>+9,.2f}",
        f"Today         {data.get('daily_pnl_pct', 0):>+13.2f}%   "
        f"Week {data.get('weekly_pnl_pct', 0):>+11.2f}%",
        f"Drawdown      {data.get('drawdown_pct', 0):>13.2f}%   "
        f"Win rate {data.get('win_rate_pct', 0):>8.1f}%",
        f"Positions     {data.get('open_positions', 0):>14}   "
        f"Trades today {data.get('trades_today', 0):>5}",
        f"Loss streak   {data.get('consecutive_losses', 0):>14}",
        "-" * width,
    ]

    regimes = data.get("regimes", {})
    if regimes:
        out.append("Regime:  " + "  ".join(f"{s}={r}" for s, r in regimes.items()))

    indicators = data.get("indicators", {})
    for symbol, values in indicators.items():
        out.append(
            f"{symbol:<12} px {values.get('close', float('nan')):>10.4f} "
            f"BB[{values.get('bb_lower', float('nan')):.4f} "
            f"{values.get('bb_mid', float('nan')):.4f} "
            f"{values.get('bb_upper', float('nan')):.4f}] "
            f"RSI {values.get('rsi', float('nan')):>5.1f} "
            f"ATR% {values.get('atr_pct', float('nan')):>5.2f} "
            f"ADX {values.get('adx', float('nan')):>5.1f} "
            f"z {values.get('zscore', float('nan')):>+5.2f}"
        )

    positions = data.get("positions", [])
    if positions:
        out.append("-" * width)
        out.append(
            f"{'SYMBOL':<12}{'SIDE':<7}{'QTY':>12}{'ENTRY':>12}{'STOP':>12}"
            f"{'TARGET':>12}{'uPnL':>11}{'R':>7}"
        )
        for pos in positions:
            out.append(
                f"{pos['symbol']:<12}{pos['side']:<7}{pos['quantity']:>12.6g}"
                f"{pos['entry_price']:>12.6g}{pos['stop_price']:>12.6g}"
                f"{pos['target_price']:>12.6g}{pos['unrealised_pnl']:>+11.2f}"
                f"{pos['unrealised_r']:>+7.2f}"
            )

    out.append("-" * width)
    out.append(f"News:   {data.get('news_status', 'n/a')}")
    blocking = data.get("gate_reasons") or []
    warnings = data.get("gate_warnings") or []
    if blocking:
        out.append("BLOCKED: " + "; ".join(blocking))
    if warnings:
        out.append("Warn:    " + "; ".join(warnings))
    out.append(f"Updated: {data.get('last_update', '')}")
    out.append(line)
    return "\n".join(out)


HTML_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>meanrev dashboard</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: dark; --bg:#0f1115; --panel:#171a21; --line:#262b36;
          --text:#e6e8ee; --muted:#8b93a7; --green:#2ecc71; --yellow:#f1c40f;
          --red:#e74c3c; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; padding:24px; }
  h1 { font-size:16px; letter-spacing:.08em; text-transform:uppercase;
       color:var(--muted); margin:0 0 16px; }
  .status { padding:16px 20px; border-radius:10px; font-size:20px; font-weight:600;
            margin-bottom:20px; border:1px solid var(--line); }
  .GREEN { background:rgba(46,204,113,.12); color:var(--green); }
  .YELLOW{ background:rgba(241,196,15,.12); color:var(--yellow); }
  .RED   { background:rgba(231,76,60,.12);  color:var(--red); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr));
          gap:12px; margin-bottom:20px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:10px;
          padding:14px 16px; }
  .card .k { color:var(--muted); font-size:11px; text-transform:uppercase;
             letter-spacing:.06em; }
  .card .v { font-size:22px; margin-top:6px; }
  table { width:100%; border-collapse:collapse; background:var(--panel);
          border:1px solid var(--line); border-radius:10px; overflow:hidden;
          margin-bottom:20px; }
  th,td { padding:9px 12px; text-align:right; border-bottom:1px solid var(--line); }
  th:first-child, td:first-child { text-align:left; }
  th { color:var(--muted); font-weight:500; font-size:11px; text-transform:uppercase; }
  .pos { color:var(--green); } .neg { color:var(--red); }
  .reasons { background:var(--panel); border:1px solid var(--line); border-radius:10px;
             padding:14px 16px; color:var(--muted); }
</style></head>
<body>
<h1>Mean-reversion bot &mdash; <span id="mode"></span></h1>
<div id="status" class="status RED">connecting&hellip;</div>
<div class="grid" id="cards"></div>
<table id="positions"><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th>
<th>Entry</th><th>Stop</th><th>Target</th><th>uPnL</th><th>R</th></tr></thead>
<tbody></tbody></table>
<table id="markets"><thead><tr><th>Symbol</th><th>Price</th><th>BB lower</th>
<th>BB mid</th><th>BB upper</th><th>RSI</th><th>ATR%</th><th>ADX</th><th>Z</th>
<th>Regime</th></tr></thead><tbody></tbody></table>
<div class="reasons" id="reasons"></div>
<script>
const n = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v))
  ? '&mdash;' : Number(v).toFixed(d);
const cls = v => v > 0 ? 'pos' : (v < 0 ? 'neg' : '');
async function refresh() {
  let s;
  try { s = await (await fetch('/api/status')).json(); }
  catch (e) {
    document.getElementById('status').textContent = 'dashboard cannot reach the bot';
    return;
  }
  document.getElementById('mode').textContent = (s.mode || '').toUpperCase();
  const labels = {GREEN:'\\u{1F7E2} TRADING ENABLED', YELLOW:'\\u{1F7E1} REDUCED RISK',
                  RED:'\\u{1F534} TRADING DISABLED'};
  const el = document.getElementById('status');
  el.className = 'status ' + s.state;
  el.textContent = labels[s.state] || s.state;
  document.getElementById('cards').innerHTML = [
    ['Equity', n(s.equity)], ['Unrealised P&L', n(s.unrealised_pnl)],
    ['Realised P&L', n(s.realised_pnl)], ['Today', n(s.daily_pnl_pct) + '%'],
    ['This week', n(s.weekly_pnl_pct) + '%'], ['Drawdown', n(s.drawdown_pct) + '%'],
    ['Open positions', s.open_positions], ['Trades today', s.trades_today],
    ['Win rate', n(s.win_rate_pct, 1) + '%'], ['Loss streak', s.consecutive_losses],
  ].map(([k, v]) => `<div class="card"><div class="k">${k}</div>
                     <div class="v">${v}</div></div>`).join('');
  document.querySelector('#positions tbody').innerHTML =
    (s.positions || []).map(p => `<tr><td>${p.symbol}</td><td>${p.side}</td>
      <td>${n(p.quantity, 6)}</td><td>${n(p.entry_price, 4)}</td>
      <td>${n(p.stop_price, 4)}</td><td>${n(p.target_price, 4)}</td>
      <td class="${cls(p.unrealised_pnl)}">${n(p.unrealised_pnl)}</td>
      <td class="${cls(p.unrealised_r)}">${n(p.unrealised_r)}</td></tr>`).join('')
    || '<tr><td colspan="8">no open positions</td></tr>';
  document.querySelector('#markets tbody').innerHTML =
    Object.entries(s.indicators || {}).map(([sym, i]) => `<tr><td>${sym}</td>
      <td>${n(i.close, 4)}</td><td>${n(i.bb_lower, 4)}</td><td>${n(i.bb_mid, 4)}</td>
      <td>${n(i.bb_upper, 4)}</td><td>${n(i.rsi, 1)}</td><td>${n(i.atr_pct)}</td>
      <td>${n(i.adx, 1)}</td><td>${n(i.zscore)}</td>
      <td>${(s.regimes || {})[sym] || '&mdash;'}</td></tr>`).join('')
    || '<tr><td colspan="10">no market data</td></tr>';
  const parts = [];
  if ((s.gate_reasons || []).length) parts.push('BLOCKED: ' + s.gate_reasons.join('; '));
  if ((s.gate_warnings || []).length) parts.push('Warnings: ' + s.gate_warnings.join('; '));
  parts.push('News: ' + (s.news_status || 'n/a'));
  parts.push('Updated: ' + (s.last_update || ''));
  document.getElementById('reasons').innerHTML = parts.join('<br>');
}
refresh(); setInterval(refresh, REFRESH_MS);
</script></body></html>
"""


def render_html(refresh_seconds: int = 5) -> str:
    """The self-contained dashboard page (no external assets, no CDN)."""
    return HTML_PAGE.replace("REFRESH_MS", str(max(1, refresh_seconds) * 1000))


def create_app(status_provider: Callable[[], Any], refresh_seconds: int = 5):
    """Build the FastAPI dashboard app.

    ``status_provider`` returns the latest ``TraderStatus`` (or ``None`` before
    the first cycle completes). FastAPI is imported lazily so the dependency is
    optional.
    """
    try:
        from fastapi import FastAPI
        from fastapi.responses import HTMLResponse, JSONResponse
    except ImportError as exc:  # pragma: no cover - environment dependent
        raise ImportError(
            "the web dashboard needs FastAPI: pip install 'fastapi[standard]' uvicorn. "
            "The console dashboard (render_console) has no dependencies."
        ) from exc

    app = FastAPI(title="meanrev dashboard", docs_url=None, redoc_url=None)
    page = render_html(refresh_seconds)

    @app.get("/", response_class=HTMLResponse)
    def index() -> str:
        return page

    @app.get("/api/status")
    def status() -> Any:
        current = status_provider()
        if current is None:
            return JSONResponse({"state": "RED", "mode": "starting",
                                 "gate_reasons": ["no completed cycle yet"]})
        return JSONResponse(json.loads(json.dumps(
            current.to_dict() if hasattr(current, "to_dict") else current, default=str
        )))

    @app.get("/api/health")
    def health() -> dict:
        current = status_provider()
        return {"ok": current is not None, "state": getattr(current, "state", "RED")}

    return app

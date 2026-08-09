# CatalogValue

**A transparent valuation engine for recorded-music catalogues.**

Paste a Spotify artist profile URL and get a defensible estimate of what the catalogue is
worth — built from discounted future streaming revenue, a quality-weighted revenue multiple
and a streaming-velocity view, blended across conservative, base and optimistic scenarios,
with every assumption visible and editable.

Built for the people who have to defend the number: independent artists, managers, labels,
publishers, catalogue investors, music lawyers and accountants.

---

## Contents

- [What it does](#what-it-does)
- [The honesty problem, and how it is handled](#the-honesty-problem-and-how-it-is-handled)
- [Running it locally](#running-it-locally)
- [Connecting real data](#connecting-real-data)
- [Architecture](#architecture)
- [The valuation model](#the-valuation-model)
- [Testing](#testing)
- [Deploying to production](#deploying-to-production)
- [Security notes](#security-notes)
- [Extending it](#extending-it)
- [Disclaimer](#disclaimer)

---

## What it does

**Valuation**

- Catalogue value as a **low / base / high** range, from three scenarios run end to end
- Three methodologies — discounted cash flow, revenue multiple, streaming velocity — blended
  at weights you control
- **Per-track valuations** that sum exactly to the catalogue headline
- Gross catalogue value, master rights value, publishing rights value and the owner's net
  economic interest, always kept apart
- Configurable projection horizon, discount rate, per-stream revenue and decay curve
- Optional residual (terminal) value beyond the horizon, off by default

**Analysis**

- Per-track decay curves driven by each track's own age, momentum, volatility and durability
- Streaming momentum score from 7-, 30- and 90-day trends
- Catalogue concentration risk: top-1/5/10 share, HHI, effective catalogue breadth, and a
  0–100 diversification score
- Catalogue quality score across eight weighted dimensions
- Confidence score with a hard ceiling tied to how the stream figures were obtained
- Named value drivers and risk factors, generated from the data rather than a template
- Six charts: daily-stream trend, projected revenue, revenue by song, concentration curve,
  scenario comparison, catalogue age profile

**Ownership**

- Master and publishing revenue split, ownership percentages, distribution commission,
  publishing admin fee, management commission and unrecouped advances
- A full ownership waterfall showing how gross revenue becomes money that reaches you
- Optional multi-platform view from your own Apple Music / YouTube / Amazon / Deezer /
  Tidal / TikTok / publishing revenue

**Product**

- Accounts, saved reports, valuation history over time, artist comparison
- Four-page PDF valuation report and full CSV export
- Revocable, expiring share links
- Admin panel for every engine default, scoring weight and provider setting
- Light / dark / system themes, mobile-first responsive throughout

---

## The honesty problem, and how it is handled

**The Spotify Web API does not publish stream counts.** It never has. Any product that shows
you "your Spotify streams" from a public API is either modelling them, scraping something it
should not, or using a licensed third-party feed.

CatalogValue is explicit about which of those it is doing, every time.

| Spotify Web API provides | Spotify Web API does **not** provide |
| --- | --- |
| Artist name, followers, genres | Stream counts (lifetime or daily) |
| 0–100 popularity index (artist + track) | Monthly listeners |
| Full released catalogue | Save rates, playlist adds, skip rates |
| Release dates, ISRCs, durations, markets | Territory-level breakdowns |

So stream volumes reach the engine one of three ways:

1. **Observed data you upload** — export from Spotify for Artists or your distributor and
   upload the CSV. Those tracks are badged `ACTUAL`, momentum becomes measurable, and the
   confidence ceiling rises to 86%.
2. **A licensed analytics provider** — implement one interface (see
   [Extending it](#extending-it)) and register it.
3. **The popularity model** — with neither of the above, daily streams are modelled from the
   popularity index. Everything it produces is badged `ESTIMATED` and confidence is capped at
   45%.

These layer per track: a CSV covering three of your forty tracks gives you observed data for
those three and keeps whatever your configured provider knows about the other thirty-seven.

Three rules are enforced throughout the codebase:

- **Nothing is invented.** A metric that cannot be obtained renders as "Data unavailable" or
  "Insufficient data", never as `0` and never as a plausible-looking guess.
- **Every number carries provenance.** Each metric travels with its source, timestamp and
  reliability, and the UI badges it `ACTUAL`, `ESTIMATED`, `PROJECTED`, `YOUR INPUT` or
  `NO DATA`.
- **No scraping.** Official documented endpoints with an app token, honouring rate limits.
  No web-player endpoints, no authentication bypass, no credential sharing.

Mock data used for development is marked as such at every layer, caps confidence at 30%, and
puts a persistent banner on the dashboard and a warning block in the PDF.

---

## Running it locally

**Requirements:** Node.js 20.9+ (22 recommended). PostgreSQL is optional for development.

```bash
cd catalogvalue
npm install
cp .env.example .env.local
npm run dev
```

Open <http://localhost:3000>.

That works with **no configuration at all**. With no Spotify credentials the app serves five
synthetic sample catalogues — growing, stable, declining, one-hit-concentrated and
sparse-data — each clearly labelled as mock. With no `DATABASE_URL` it uses a JSON-file store
so accounts and saved reports work without standing up a database.

### Minimum useful configuration

```bash
# .env.local
AUTH_SECRET=          # node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
SPOTIFY_CLIENT_ID=    # https://developer.spotify.com/dashboard
SPOTIFY_CLIENT_SECRET=
```

With Spotify credentials set, real artist URLs work. Stream volumes will be `ESTIMATED` from
the popularity model until you upload a CSV or connect an analytics provider.

### With PostgreSQL

```bash
createdb catalogvalue
echo 'DATABASE_URL=postgres://localhost:5432/catalogvalue' >> .env.local
npm run db:migrate
npm run dev
```

`db/schema.sql` is idempotent and can be re-applied safely.

### First admin account

The first account created on a fresh deployment is an administrator. After that, add emails
to `ADMIN_EMAILS` (comma-separated) or promote users from the admin panel.

### Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build and serve |
| `npm test` | Valuation-engine and provider test suite |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate` | Apply `db/schema.sql` |

---

## Connecting real data

### Uploading your own figures (no integration needed)

Run a valuation, open **Assumptions → Your data**, and upload a CSV. Column names are matched
case-insensitively:

| Field | Accepted headers |
| --- | --- |
| Track | `track`, `track name`, `song`, `song name`, `title`, `track title` |
| ISRC | `isrc` |
| Date | `date`, `day`, `stream date`, `reporting date` (ISO `YYYY-MM-DD`) |
| Streams | `streams`, `plays`, `stream count`, `total streams`, `quantity` |

A date column gives you a daily series and therefore real momentum, volatility and trend
scores. Without one, you get an observed total but no trend. ISRC matching is preferred; where
two tracks share a normalised title the row is skipped rather than guessed at, because
attributing streams to the wrong recording is worse than having none.

Uploaded files are used for that request and are not stored.

### Environment reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `AUTH_SECRET` | — | **Required in production.** 32+ random characters |
| `DATABASE_URL` | — | PostgreSQL. Omit for the JSON-file dev store |
| `PGSSLMODE` | — | Set `require` for hosted Postgres |
| `SPOTIFY_CLIENT_ID` / `_SECRET` | — | Spotify Web API app credentials |
| `SPOTIFY_MARKET` | `US` | ISO market for catalogue queries |
| `CATALOG_DATA_PROVIDER` | `auto` | `spotify`, `mock`, or `auto` |
| `STREAMING_HISTORY_PROVIDER` | `auto` | `none`, `mock`, or your adapter's id |
| `STREAMING_HISTORY_API_KEY` | — | Credential for that adapter |
| `NEXT_PUBLIC_APP_URL` | `http://localhost:3000` | Base URL used in share links |
| `ADMIN_EMAILS` | — | Comma-separated emails auto-granted admin |
| `RATE_LIMIT_VALUATIONS_PER_HOUR` | `60` | Per user/IP; `0` disables |

---

## Architecture

```
catalogvalue/
├── db/schema.sql                     PostgreSQL DDL (idempotent)
└── src/
    ├── app/
    │   ├── page.tsx                  Landing + artist URL input
    │   ├── valuation/                Dashboard (client-orchestrated)
    │   ├── reports/                  Saved reports + valuation history
    │   ├── compare/                  Multi-artist comparison
    │   ├── share/[token]/            Public read-only report
    │   ├── admin/                    Configuration, usage, users
    │   ├── methodology/              Full public documentation
    │   └── api/                      Route handlers
    ├── components/
    │   ├── ui/primitives.tsx         Buttons, cards, badges, meters
    │   ├── charts/Charts.tsx         All six dashboard charts
    │   └── dashboard/                Headline, KPIs, song table, panels
    └── lib/
        ├── valuation/                ← the engine (pure, no I/O)
        │   ├── types.ts              Domain types + Metric<T> provenance
        │   ├── config.ts             Every default + zod validation
        │   ├── decay.ts              Retention curve and per-track profiles
        │   ├── momentum.ts           Series stats, trends, flags
        │   ├── concentration.ts      HHI, top-N shares, diversification
        │   ├── revenue.ts            Ownership waterfall
        │   ├── methods.ts            DCF, multiple, velocity, hybrid
        │   ├── scoring.ts            Quality, confidence, track scores
        │   └── engine.ts             Orchestrator
        ├── providers/                ← the data layer (all I/O)
        │   ├── types.ts              Provider interfaces
        │   ├── registry.ts           Resolution + snapshot assembly
        │   ├── spotify/              Official Web API client
        │   ├── streaming/            CSV + popularity model
        │   └── mock/                 Synthetic development data
        ├── db/                       Repository interface + PG / JSON adapters
        ├── auth/                     Sessions, passwords, guards
        └── export/                   CSV writer + PDF report
```

**The engine is pure.** `src/lib/valuation/` contains no framework imports and performs no
I/O. It takes a `CatalogSnapshot` plus assumptions and returns a fully-explained
`ValuationResult`. That is what makes it exhaustively testable and what lets the data layer
change without touching the maths.

**The data layer is the only thing that knows where numbers come from.** Everything
downstream consumes the assembled snapshot.

**Nothing hard-codes an economic assumption.** Every rate, weight, band and threshold lives in
`config.ts`, is overridable from the admin panel, and is validated by zod before it can reach
the engine.

---

## The valuation model

### 1. Streams → revenue

```
dailyStreams × revenuePerStream = dailyGrossRevenue
```

Where a daily series exists, the projection baseline is that track's **30-day average**, not
its latest single day — one day is far too noisy to annualise.

### 2. The ownership waterfall

```
net = gross × masterShare      × (1 − distribution) × masterOwnership
    + gross × publishingShare  × (1 − adminFee)     × publishingOwnership
    − management − unrecoupedAdvance
```

The quoted per-stream figure is what reaches rights holders in aggregate; it splits between
recording and composition (79% / 21% by default, itself editable).

### 3. The decay curve

Recorded music does not decline at a constant percentage. It falls steeply for a year or two
and then flattens into a long tail:

```
R(a) = floor + (1 − floor) · (1 + a/τ)^(−β)
```

Year *y* is projected as `R(t + y) / R(t)` where *t* is the track's current age, so an
eight-year-old track sits on the flat part of the curve rather than being punished as though
it had just been released. Base defaults: β = 0.9, τ = 1.1 years, floor = 6%.

Each track's curve is then adjusted for what its own data says:

| Flag | Effect |
| --- | --- |
| **Evergreen** (3+ yrs, still performing) | β −40%, floor more than tripled |
| **New release** (< 6 months) | β +25% — the release spike falls away |
| **Viral spike** | Baseline pulled back to 60% of current, no growth overlay, β +35% |
| **High volatility** | β +12%, floor reduced |
| **Dormant** | Already at floor; gentler decay, no upside |

A bounded near-term growth overlay from measured momentum sits on top, fading over ~18 months,
capped at ±40% in the base case. **A growing catalogue is not projected with the same decay as
a declining one, and transient virality is normalised rather than extrapolated into a ten-year
annuity.**

### 4. Three methods, one range

**A — Discounted cash flow.** `PV = Σ netRevenue(y) / (1 + r)^(y − 0.5)`, mid-year convention,
12% base default. Residual value available but off by default.

**B — Revenue multiple.** Annualised net revenue × a multiple selected from the quality score
and interpolated within its band:

| Quality | Multiple | Character |
| --- | --- | --- |
| 0–34 | 3–5× | Declining / low quality |
| 35–59 | 5–8× | Established |
| 60–79 | 8–12× | Strong evergreen |
| 80+ | 12–16× | Exceptional / high growth |

*Illustrative modelling assumptions for catalogues of a given quality — not observed
transaction comparables.*

**C — Streaming velocity.** Next year's projected net revenue × the same multiple, tilted up
to ±25% on momentum.

**Blend.** `0.5 · DCF + 0.3 · Multiple + 0.2 · Velocity`, weights configurable and normalised.
All three run under each scenario; those three blended results become the low, base and high.
Per-track values are allocated pro-rata by share of catalogue present value, so the song table
always sums to the headline.

### 5. Scoring

**Quality (0–100)** — weighted across revenue scale, diversification, momentum, stability,
evergreen share, depth, release consistency and data quality. A sub-score that cannot be
computed is dropped from the average and reported as insufficient data — never silently
treated as zero (which understates) or as a neutral 50 (which fabricates a signal).

**Diversification (0–100)** — from the HHI of stream shares, combining evenness with effective
breadth.

**Momentum (0–100)** — 7-, 30- and 90-day trends plus the regression slope of the recent daily
series, logistically squashed around a neutral 50. Reported as insufficient data without a
series, never inferred from popularity.

**Confidence (0–100)** — data source, history depth, coverage, stability, spike exposure,
catalogue size and release-date coverage, then a hard ceiling based on whether stream volumes
were observed (86%) or modelled (45%). Mock data caps at 30%.

---

## Testing

```bash
npm test        # 107 tests
npm run typecheck
```

The suite covers the parts where a silent error would be most expensive:

- **Revenue waterfall** — splits sum back to gross, commissions apply in the right order,
  never negative, `netToGrossRatio` matches the full computation
- **Decay curve** — monotonic, floored, older tracks decay more slowly than new ones relative
  to today, growth overlays bounded, spikes normalised rather than extrapolated
- **Concentration** — HHI, effective track count, one-hit vs even-catalogue separation
- **Momentum** — rising/falling/flat classification, refusal to score short series, unsorted
  input handled, spike and evergreen detection
- **Methods** — discounting reduces value, terminal value stable at edge cases, multiples
  interpolate and rise with quality, unknown quality takes the conservative multiple
- **End to end** — low ≤ base ≤ high, per-track values sum to the catalogue value in every
  scenario, ownership changes move net but not gross, advances floor at zero, revenue scales
  linearly with the per-stream rate, higher discount rates reduce value, determinism
- **Edge cases** — empty catalogue, all-dormant catalogue, missing release dates, tracks with
  no stream figure, 50M streams/day, no history at all, zero hybrid weights
- **Data integrity** — confidence ceilings enforced, mock data capped and warned, missing
  metrics never rendered as zero
- **Providers** — URL parsing across every paste format, popularity-model monotonicity and
  anchors, CSV quoting/escaping/injection, provider layering, ambiguous-title refusal

---

## Deploying to production

### Vercel (recommended)

1. Import the repository; set the **root directory** to `catalogvalue`.
2. Provision PostgreSQL (Vercel Postgres, Neon, Supabase — any works).
3. Set environment variables:
   ```
   AUTH_SECRET=<32+ random chars>
   DATABASE_URL=<connection string>
   PGSSLMODE=require
   SPOTIFY_CLIENT_ID=...
   SPOTIFY_CLIENT_SECRET=...
   NEXT_PUBLIC_APP_URL=https://your-domain.com
   ADMIN_EMAILS=you@your-domain.com
   ```
4. Apply the schema: `DATABASE_URL=... npm run db:migrate` (or `psql "$DATABASE_URL" -f
   db/schema.sql`). The app also applies it on first boot when the file is readable.
5. Deploy, then create your account — the first one is an administrator.

The PDF route declares `maxDuration = 60`; on Vercel Hobby that is capped lower, which is fine
for typical catalogues but may need a Pro plan for very large ones.

### Docker / any Node host

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["npm", "start"]
```

```bash
docker build -t catalogvalue .
docker run -p 3000:3000 --env-file .env.production catalogvalue
```

Set `output: "standalone"` in `next.config.ts` for a smaller image if you prefer.

### AWS / Cloudflare

Standard Next.js 15 App Router with Node runtime route handlers — deploys via SST, Amplify,
`@opennextjs/aws` or `@opennextjs/cloudflare` without modification. The two constraints:
`pg` and `@react-pdf/renderer` must stay server-external (already configured in
`next.config.ts`), and PDF rendering needs the Node runtime, not Edge.

### Production checklist

- [ ] `AUTH_SECRET` set to 32+ random characters (the app refuses to issue sessions without it)
- [ ] `DATABASE_URL` set — the admin panel warns loudly if you are still on the JSON store
- [ ] Schema applied
- [ ] `NEXT_PUBLIC_APP_URL` set to the real origin (share links and CSRF checks use it)
- [ ] HTTPS terminated (session cookies set `secure` in production)
- [ ] `RATE_LIMIT_VALUATIONS_PER_HOUR` tuned to your Spotify API quota
- [ ] First admin account created, `ADMIN_EMAILS` set for the rest
- [ ] Engine defaults reviewed in the admin panel

---

## Security notes

- **Sessions** — signed HS256 JWT in an `httpOnly`, `secure`, `SameSite=Lax` cookie; 7-day
  expiry, verified server-side on every request. Admin routes re-check the role against the
  database rather than trusting the token, so a revoked admin loses access immediately.
- **Passwords** — bcrypt cost 12, pure-JS so there is no native build step. Length-first
  policy. Login runs a comparison even for unknown accounts so timing does not leak existence.
- **CSRF** — `SameSite=Lax` plus an explicit Origin check on every state-changing route.
- **Rate limiting** — durable fixed-window counters in the database (not an in-process map,
  which would be useless on serverless). Separate buckets per IP and per account on login.
- **Authorisation** — reports are ownership-checked before anything is returned; another
  user's valid report ID reads as 404, not 403.
- **Share links** — 192-bit random tokens, expiring and revocable, `noindex`.
- **SQL** — parameterised queries throughout; no interpolation of user input anywhere.
- **CSV injection** — cells beginning `= + - @` or a control character are prefixed so
  spreadsheets treat them as text.
- **Secrets** — provider credentials come from the environment only. The admin API returns
  whether each is configured, never its value.
- **Headers** — `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`,
  `Permissions-Policy` on every response.

---

## Extending it

### Adding a licensed streaming-data provider

Implement one interface:

```ts
// src/lib/providers/streaming/SongstatsProvider.ts
import type { StreamingHistoryProvider, TrackStreamData, ProviderDescriptor } from "../types";

export class SongstatsProvider implements StreamingHistoryProvider {
  constructor(private readonly apiKey: string) {}

  describe(): ProviderDescriptor {
    return {
      id: "songstats",
      label: "Songstats",
      kind: "streaming-history",
      provenance: "ACTUAL",       // drives the ACTUAL/ESTIMATED badges
      reliability: 0.9,
      supplies: ["track.dailyStreams", "track.history"],
      missing: ["territory split"], // surfaced honestly in the data-sources panel
      isMock: false,
    };
  }

  isConfigured() { return Boolean(this.apiKey); }

  async getStreamData(artistId: string, tracks: CatalogTrack[]) {
    // Return a Map<trackId, TrackStreamData>.
    // Tracks you have no data for must be ABSENT from the map — never zero-filled.
  }
}
```

Register it in `resolveStreamingProvider()` in `src/lib/providers/registry.ts`, then set
`STREAMING_HISTORY_PROVIDER=songstats`. Nothing else changes — not the engine, not the API,
not the UI. Confidence ceilings, badges and the data-sources panel all follow automatically
from the descriptor.

`MarketDataProvider` and `SocialDataProvider` interfaces exist on the same pattern for
transaction benchmarks and TikTok/YouTube momentum.

### Changing the model

Everything economic lives in `src/lib/valuation/config.ts` and is editable at runtime from the
admin panel. Change code defaults only when you want to move the shipped baseline; use the
admin panel for operational tuning.

---

## Disclaimer

**CatalogValue produces estimates, not appraisals.**

A CatalogValue report is not a guaranteed market value, a formal appraisal, an investment
recommendation, or an offer to purchase a catalogue. Spotify does not pay a universal fixed
amount per stream — actual revenue depends on territory, rights ownership, contracts,
licensing arrangements, subscription and ad-supported mix, distributors, labels, publishers,
taxes and other deductions. Figures marked ESTIMATED are modelled rather than observed, and
figures marked PROJECTED are forward-looking and will differ from actual outcomes. Do not rely
on a CatalogValue report as the sole basis for a transaction.

CatalogValue is not affiliated with, endorsed by, or sponsored by Spotify AB.

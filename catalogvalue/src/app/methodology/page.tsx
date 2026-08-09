import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui/primitives";
import { DEFAULT_ENGINE_CONFIG } from "@/lib/valuation/config";

export const metadata: Metadata = {
  title: "Methodology",
  description:
    "How CatalogValue values a music catalogue: the decay curve, the ownership waterfall, the three valuation methods, the scoring system, and exactly what Spotify's public API can and cannot provide.",
};

export default function MethodologyPage() {
  const c = DEFAULT_ENGINE_CONFIG;

  return (
    <article className="mx-auto max-w-3xl space-y-10 py-6">
      <header>
        <p className="eyebrow">Documentation</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Methodology</h1>
        <p className="mt-3 text-sm leading-relaxed text-[var(--text-muted)]">
          A valuation you cannot interrogate is not worth much. This page documents every step the engine takes, the
          defaults it starts from, and the limits of the data it has to work with. The same derivation, populated with
          your own numbers, appears inside each report under &ldquo;How we calculated your valuation&rdquo;.
        </p>
      </header>

      <Section id="data" title="1. Where the data comes from">
        <p>
          CatalogValue reads Spotify catalogue metadata through the official Web API using the Client Credentials
          flow. It does not scrape the web player, does not touch private endpoints, does not ask for your Spotify
          password, and honours the API&apos;s documented rate limits.
        </p>
        <p>
          That API is generous with metadata and silent about streams. It provides artist name, follower count,
          genres, the full released catalogue, release dates, ISRCs, durations, market availability, and a{" "}
          <strong>0–100 popularity index</strong> for the artist and each track. It does <strong>not</strong> provide
          stream counts, monthly listeners, save rates, playlist adds or territory splits — those live in Spotify for
          Artists, which is gated to the rights holder.
        </p>
        <p>So stream volumes reach the engine through one of three routes, and the report always says which:</p>
        <ul>
          <li>
            <strong>Observed data you upload.</strong> Export your figures from Spotify for Artists or your
            distributor and upload the CSV. Those tracks are badged <strong>ACTUAL</strong>, momentum becomes
            measurable, and the confidence ceiling rises to{" "}
            {Math.round(c.thresholds.actualDataConfidenceCap * 100)}%.
          </li>
          <li>
            <strong>A licensed analytics provider.</strong> The data layer is modular — implement the{" "}
            <code>StreamingHistoryProvider</code> interface for Songstats, Chartmetric, Soundcharts or similar,
            register it, and nothing else in the application changes.
          </li>
          <li>
            <strong>The popularity model.</strong> With neither of the above, the engine estimates daily streams from
            the popularity index. Everything it produces is badged <strong>ESTIMATED</strong> and confidence is capped
            at {Math.round(c.thresholds.estimatedDataConfidenceCap * 100)}%.
          </li>
        </ul>
        <Formula>
          dailyStreams ≈ {c.popularityModel.coefficient} · e<sup>{c.popularityModel.exponent} · popularity</sup> ·
          ageDamping(age)
        </Formula>
        <p>
          The calibration is anchored so popularity 50 lands near 4,000 streams/day and popularity 80 near 250,000. It
          is accurate to an order of magnitude, no better. Treat the low/high band as the answer and the point
          estimate as its midpoint. Where a metric cannot be obtained at all, the report prints{" "}
          <strong>Data unavailable</strong> rather than a plausible-looking number.
        </p>
      </Section>

      <Section id="decay" title="2. The catalogue decay curve">
        <p>
          Recorded music does not decline at a constant percentage. It falls steeply in the first year or two after
          release and then flattens into a long tail. The engine models a track&apos;s streaming rate as a retention
          function of its age:
        </p>
        <Formula>R(a) = floor + (1 − floor) · (1 + a/τ)<sup>−β</sup></Formula>
        <p>
          The projection for year <em>y</em> is expressed relative to the rate observed today, so the multiplier is
          R(t + y) / R(t) where t is the track&apos;s current age. A five-year-old track is already on the flat part of
          the curve and is not punished as though it had just been released; a track from last month gets the steep
          early decline it deserves. Base-case defaults are β = {c.scenarios.base.decayExponent}, τ ={" "}
          {c.scenarios.base.decayTimescale} years and an evergreen floor of{" "}
          {(c.scenarios.base.evergreenFloor * 100).toFixed(0)}%.
        </p>
        <p>Each track&apos;s curve is then adjusted for what the data says about that specific track:</p>
        <ul>
          <li>
            <strong>Evergreen</strong> — over {c.thresholds.evergreenAgeYears} years old, still streaming
            meaningfully, not in freefall: β falls by 40% and the floor rises more than threefold.
          </li>
          <li>
            <strong>New release</strong> — under {c.thresholds.newReleaseAgeYears * 12} months old: β rises 25% to
            reflect the release spike falling away.
          </li>
          <li>
            <strong>Viral spike</strong> — recent streams far above the 90-day base: the run rate is first pulled back
            to {(c.scenarios.base.spikeNormalisation * 100).toFixed(0)}% of its current level, no growth overlay is
            applied, and decay steepens. Transient virality is not extrapolated into a ten-year annuity.
          </li>
          <li>
            <strong>High volatility, dormant, seasonal</strong> — each shifts the curve and the confidence score.
          </li>
        </ul>
        <p>
          On top of the curve sits a bounded near-term growth overlay driven by measured momentum, fading out over
          roughly 18 months and capped at ±{(c.scenarios.base.maxGrowthOverlay * 100).toFixed(0)}% in the base case. A
          catalogue that is growing is not valued on the same assumptions as one in decline.
        </p>
      </Section>

      <Section id="ownership" title="3. The ownership waterfall">
        <p>
          Gross catalogue revenue and the money that reaches you are different numbers, and conflating them is the
          most common error in catalogue valuation. The engine keeps four figures apart at all times: gross, master,
          publishing, and your net economic interest.
        </p>
        <Formula>
          net = gross × masterShare × (1 − distribution) × masterOwnership
          <br />
          &nbsp;&nbsp;&nbsp;&nbsp;+ gross × publishingShare × (1 − adminFee) × publishingOwnership
          <br />
          &nbsp;&nbsp;&nbsp;&nbsp;− management − unrecoupedAdvance
        </Formula>
        <p>
          The quoted &ldquo;per stream&rdquo; figure is what reaches rights holders in aggregate; it then splits
          between the recording and composition sides — {(c.ownership.masterRevenueShare * 100).toFixed(0)}% /{" "}
          {(c.ownership.publishingRevenueShare * 100).toFixed(0)}% by default, itself an assumption you can change.
          The application never assumes you own 100% of anything; it asks.
        </p>
      </Section>

      <Section id="methods" title="4. Three valuation methods">
        <h3>Method A — discounted future streaming revenue</h3>
        <p>
          Project net revenue across the horizon using the per-track curves, then discount each year to present value
          with mid-year convention at a configurable rate (base default{" "}
          {(c.scenarios.base.discountRate * 100).toFixed(0)}%).
        </p>
        <Formula>PV = Σ netRevenue(y) / (1 + r)<sup>y − 0.5</sup></Formula>
        <p>
          A residual value beyond the horizon, as a declining perpetuity, is available but{" "}
          <strong>off by default</strong> — the conservative choice, and shown as a separate line when enabled.
        </p>

        <h3>Method B — revenue multiple</h3>
        <p>
          Annualised net revenue times a multiple selected from the catalogue quality score and interpolated within
          its band, so 79/100 and 61/100 do not land on the same number.
        </p>
        <ul>
          {c.multipleBands.map((b, i) => (
            <li key={i}>
              Quality {b.minQuality}+ — <strong>{b.low}–{b.high}×</strong> — {b.label}
            </li>
          ))}
        </ul>
        <p className="text-[var(--text-muted)]">
          These are illustrative modelling assumptions for catalogues of a given quality. They are not observed
          transaction comparables and must not be presented as market evidence.
        </p>

        <h3>Method C — streaming velocity</h3>
        <p>
          Next year&apos;s projected net revenue times the same multiple, tilted by up to ±25% on measured momentum —
          the view an acquirer takes of what the asset earns next year rather than what it earned last year.
        </p>

        <h3>The blend</h3>
        <Formula>
          value = {c.hybridWeights.dcf} · DCF + {c.hybridWeights.multiple} · Multiple + {c.hybridWeights.velocity} ·
          Velocity
        </Formula>
        <p>
          All three run under each of the conservative, base and optimistic scenarios — each with its own per-stream
          rate, discount rate, decay curve and growth cap — and those three blended results become the low, base and
          high of the headline range. Track-level values are then allocated pro-rata by each track&apos;s share of
          catalogue present value, so the song table always adds up to the headline.
        </p>
      </Section>

      <Section id="scores" title="5. Scoring">
        <p>
          <strong>Catalogue quality (0–100)</strong> is a weighted composite of revenue scale, diversification,
          momentum, stability, evergreen share, catalogue depth, release consistency and data quality. A sub-score
          that cannot be computed is dropped from the weighted average and listed as insufficient data — never
          silently treated as zero, which would understate the catalogue, nor as a neutral 50, which would fabricate a
          signal.
        </p>
        <p>
          <strong>Diversification (0–100)</strong> comes from the Herfindahl-Hirschman Index of stream shares,
          combining how evenly streams are spread with how many effective tracks exist. Top-1, top-5 and top-10 shares
          are reported alongside it.
        </p>
        <p>
          <strong>Momentum (0–100)</strong> blends the 7-day, 30-day and 90-day trends and the regression slope of the
          recent daily series, logistically squashed around a neutral 50. Without a daily series it is reported as
          insufficient data, not guessed from popularity.
        </p>
        <p>
          <strong>Confidence (0–100)</strong> weighs the data source, history depth, catalogue coverage, signal
          stability, spike exposure, catalogue size and release-date coverage — then applies a hard ceiling based on
          whether stream volumes were observed or modelled. A beautifully consistent model built on estimates is still
          built on estimates.
        </p>
      </Section>

      <Section id="disclaimer" title="6. Disclaimer">
        <Card className="border-[var(--negative)] bg-[var(--negative-soft)]">
          <p className="text-xs leading-relaxed">
            This valuation is an estimate produced by a model. It is <strong>not</strong> a guaranteed market value, a
            formal appraisal, an investment recommendation, or an offer to purchase a catalogue. Spotify does not pay a
            universal fixed amount per stream; actual revenue depends on territory, rights ownership, contracts,
            licensing arrangements, subscription and ad-supported mix, distributors, labels, publishers, taxes and
            other deductions. Figures marked ESTIMATED are modelled rather than observed, and figures marked PROJECTED
            are forward-looking and will differ from actual outcomes. Do not rely on a CatalogValue report as the sole
            basis for a transaction. CatalogValue is not affiliated with, endorsed by, or sponsored by Spotify AB.
          </p>
        </Card>
      </Section>

      <p className="text-sm">
        <Link href="/" className="text-[var(--accent)] underline underline-offset-2">
          Value a catalogue →
        </Link>
      </p>
    </article>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <div className="prose-cv mt-3 space-y-3 text-sm leading-relaxed text-[var(--text)] [&_code]:rounded [&_code]:bg-[var(--surface-2)] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_h3]:mt-5 [&_h3]:text-sm [&_h3]:font-semibold [&_li]:leading-relaxed [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
        {children}
      </div>
    </section>
  );
}

function Formula({ children }: { children: React.ReactNode }) {
  return (
    <div className="scroll-x rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3">
      <p className="mono whitespace-nowrap text-[12px] leading-relaxed">{children}</p>
    </div>
  );
}

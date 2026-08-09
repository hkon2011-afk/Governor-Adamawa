import Link from "next/link";
import {
  BarChart3,
  FileDown,
  GitCompare,
  Layers,
  LineChart,
  ShieldCheck,
  SlidersHorizontal,
  TrendingUp,
} from "lucide-react";
import { ArtistUrlForm } from "@/components/ArtistUrlForm";
import { Card } from "@/components/ui/primitives";

export default function HomePage() {
  return (
    <div className="mx-auto max-w-[1100px]">
      {/* Hero -------------------------------------------------------------- */}
      <section className="pb-10 pt-6 sm:pt-12">
        <p className="eyebrow">Music catalogue valuation</p>
        <h1 className="mt-3 max-w-3xl text-[clamp(2rem,5vw,3.25rem)] font-semibold leading-[1.08] tracking-[-0.02em]">
          What is my music catalogue worth?
        </h1>
        <p className="mt-4 max-w-2xl text-[15px] leading-relaxed text-[var(--text-muted)]">
          A transparent valuation engine for recorded-music catalogues. Discounted future streaming revenue, a
          quality-weighted revenue multiple and a streaming-velocity view — blended into one range, with every
          assumption visible and editable.
        </p>

        <Card className="mt-8">
          <ArtistUrlForm autoFocus />
        </Card>

        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          <MiniStat icon={LineChart} title="Per-track decay curves" body="Each song is projected on its own age, momentum and durability — not one blanket rate." />
          <MiniStat icon={Layers} title="Three methodologies" body="DCF, revenue multiple and streaming velocity, blended at weights you control." />
          <MiniStat icon={ShieldCheck} title="Nothing invented" body="Every figure is badged ACTUAL, ESTIMATED or PROJECTED. Missing data says so." />
        </div>
      </section>

      {/* Honesty panel ----------------------------------------------------- */}
      <section className="py-8">
        <Card className="border-[var(--warning)] bg-[var(--warning-soft)]">
          <h2 className="text-sm font-semibold">What Spotify&apos;s public API can and cannot tell us</h2>
          <div className="mt-3 grid gap-5 sm:grid-cols-2">
            <div>
              <p className="eyebrow mb-2">Available from the official API</p>
              <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--text)]">
                <li>• Artist name, followers, genres</li>
                <li>• A 0–100 popularity index per artist and per track</li>
                <li>• Release dates, ISRCs, durations, market availability</li>
                <li>• The full released catalogue</li>
              </ul>
            </div>
            <div>
              <p className="eyebrow mb-2">Not available from the official API</p>
              <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--text)]">
                <li>• Stream counts — lifetime or daily</li>
                <li>• Monthly listeners</li>
                <li>• Save rates, playlist adds, skip rates</li>
                <li>• Territory-level breakdowns</li>
              </ul>
            </div>
          </div>
          <p className="mt-4 text-xs leading-relaxed text-[var(--text)]">
            So CatalogValue does one of two things, and always tells you which. With no stream data connected, it{" "}
            <strong>models</strong> stream volumes from the popularity index, badges every resulting figure{" "}
            <strong>ESTIMATED</strong> and caps the confidence score. Upload your own Spotify for Artists CSV export —
            or connect a licensed analytics provider — and those tracks switch to <strong>ACTUAL</strong> observed
            data with a much higher confidence ceiling. It never scrapes Spotify, and it never invents a number to
            fill a gap.
          </p>
        </Card>
      </section>

      {/* Feature grid ------------------------------------------------------ */}
      <section className="py-8">
        <h2 className="text-lg font-semibold tracking-tight">Built for people who have to defend the number</h2>
        <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Feature
            icon={TrendingUp}
            title="Momentum-aware projections"
            body="A catalogue growing 30% year-on-year is not projected with the same decay as one in decline. Short-lived viral spikes are normalised towards a sustainable baseline instead of extrapolated."
          />
          <Feature
            icon={BarChart3}
            title="Concentration risk"
            body="Top-1, top-5 and top-10 share, HHI-based effective catalogue breadth, and a 0–100 diversification score. One song at 90% of streams is priced very differently from twenty songs at 5%."
          />
          <Feature
            icon={SlidersHorizontal}
            title="Your ownership, not an assumption"
            body="Master and publishing splits, distribution commission, admin fees, management, unrecouped advances. Gross catalogue value and your net economic interest are always shown apart."
          />
          <Feature
            icon={GitCompare}
            title="Scenario engine"
            body="Conservative, base and optimistic run end to end — different per-stream rates, discount rates, decay curves and growth caps — producing a genuine range rather than a point estimate ± 20%."
          />
          <Feature
            icon={FileDown}
            title="Fund-grade exports"
            body="A four-page PDF with headline range, scenario table, projection schedule, track detail, assumptions, methodology and risk factors. Plus a full CSV of every track."
          />
          <Feature
            icon={Layers}
            title="Multi-platform view"
            body="Enter revenue from Apple Music, YouTube, Amazon, Deezer, Tidal or TikTok and see the Spotify-only valuation alongside the total-digital one, clearly distinguished."
          />
        </div>
      </section>

      {/* How it works ------------------------------------------------------ */}
      <section className="py-8">
        <h2 className="text-lg font-semibold tracking-tight">How the number is built</h2>
        <ol className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { n: "01", t: "Daily streams → daily revenue", d: "Streams multiplied by a configurable rights-holder revenue-per-stream assumption." },
            { n: "02", t: "Ownership waterfall", d: "Master/publishing split, ownership percentages, distribution, admin and management deductions." },
            { n: "03", t: "Project the curve", d: "Per-track retention curve on the track's own age, momentum and durability flags, across a 10-year horizon." },
            { n: "04", t: "Three methods, one range", d: "DCF, revenue multiple and velocity, blended, then run through all three scenarios." },
          ].map((step) => (
            <li key={step.n} className="card p-4">
              <span className="mono text-[11px] text-[var(--accent)]">{step.n}</span>
              <p className="mt-1.5 text-sm font-medium">{step.t}</p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">{step.d}</p>
            </li>
          ))}
        </ol>
        <p className="mt-4 text-xs text-[var(--text-muted)]">
          The full derivation, including every formula, is shown inside each report and documented on the{" "}
          <Link href="/methodology" className="text-[var(--accent)] underline underline-offset-2">
            methodology page
          </Link>
          .
        </p>
      </section>

      {/* Disclaimer -------------------------------------------------------- */}
      <section className="py-8">
        <Card className="border-[var(--border-strong)]">
          <h2 className="text-sm font-semibold">Important</h2>
          <p className="mt-2 text-xs leading-relaxed text-[var(--text-muted)]">
            CatalogValue produces an <strong>estimate</strong>. It is not a guaranteed market value, a formal
            appraisal, an investment recommendation, or an offer to purchase a catalogue. Spotify does not pay a
            universal fixed amount per stream — actual revenue depends on territory, rights ownership, contracts,
            licensing arrangements, subscription and ad-supported mix, distributors, labels, publishers, taxes and
            other deductions. Treat the range as a starting point for a conversation, not as a price.
          </p>
        </Card>
      </section>
    </div>
  );
}

function MiniStat({ icon: Icon, title, body }: { icon: typeof LineChart; title: string; body: string }) {
  return (
    <div className="card p-4">
      <Icon className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
      <p className="mt-2 text-[13px] font-medium">{title}</p>
      <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">{body}</p>
    </div>
  );
}

function Feature({ icon: Icon, title, body }: { icon: typeof LineChart; title: string; body: string }) {
  return (
    <Card>
      <Icon className="h-4.5 w-4.5 text-[var(--accent)]" aria-hidden="true" />
      <h3 className="mt-3 text-sm font-semibold">{title}</h3>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-muted)]">{body}</p>
    </Card>
  );
}

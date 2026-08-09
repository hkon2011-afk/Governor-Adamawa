"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Card, CardHeader, Chip, ProvenanceBadge, ScoreMeter } from "@/components/ui/primitives";
import { compactNumber, cx, dateTime, percent, relativeTime, scoreOutOf100, usd } from "@/lib/format";
import type { ScoreResult, ValuationResult } from "@/lib/valuation/types";

// ---------------------------------------------------------------------------
// Score breakdown
// ---------------------------------------------------------------------------

export function ScoreBreakdown({
  title,
  subtitle,
  result,
}: {
  title: string;
  subtitle?: string;
  result: ScoreResult;
}) {
  return (
    <Card>
      <CardHeader
        title={title}
        subtitle={subtitle}
        action={
          <div className="text-right">
            <p className="tnum text-2xl font-semibold leading-none">{scoreOutOf100(result.score)}</p>
            {result.score !== null ? <p className="text-[10px] text-[var(--text-subtle)]">out of 100</p> : null}
          </div>
        }
      />
      <ul className="space-y-3">
        {result.breakdown.map((item) => (
          <li key={item.key}>
            <div className="flex items-baseline justify-between gap-3">
              <p className="text-xs font-medium">
                {item.label}
                {item.weight > 0 ? (
                  <span className="ml-1.5 text-[10px] font-normal text-[var(--text-subtle)]">
                    weight {percent(item.weight, 0)}
                  </span>
                ) : null}
              </p>
              <p className={cx("tnum shrink-0 text-xs font-medium", item.score === null && "text-[var(--text-subtle)]")}>
                {item.score === null ? "Insufficient data" : item.score}
              </p>
            </div>
            {item.score !== null ? <ScoreMeter value={item.score} label={item.label} className="mt-1.5" /> : null}
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{item.detail}</p>
          </li>
        ))}
      </ul>
      {result.unavailable.length > 0 ? (
        <p className="mt-4 border-t border-[var(--border)] pt-3 text-[11px] leading-relaxed text-[var(--text-muted)]">
          Excluded from the weighted score because the underlying data is unavailable:{" "}
          {result.unavailable.join(", ")}. The score is computed across the remaining inputs rather than substituting
          a placeholder value.
        </p>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Concentration
// ---------------------------------------------------------------------------

export function ConcentrationPanel({ result }: { result: ValuationResult }) {
  const c = result.concentration;
  const tone =
    c.riskLabel === "Low" ? "positive" : c.riskLabel === "Moderate" ? "info" : c.riskLabel === "Elevated" ? "warning" : "negative";

  return (
    <Card>
      <CardHeader
        title="Catalogue concentration risk"
        subtitle="How much of the catalogue's income depends on how few songs."
        action={<Chip tone={c.riskLabel === "Insufficient data" ? "neutral" : tone}>{c.riskLabel} risk</Chip>}
      />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        <Stat label="Top 1 song" value={percent(c.top1Percent, 1)} />
        <Stat label="Top 5 songs" value={percent(c.top5Percent, 1)} />
        <Stat label="Top 10 songs" value={percent(c.top10Percent, 1)} />
        <Stat
          label="Revenue-generating tracks"
          value={
            c.meaningfulTrackCount === null
              ? "Data unavailable"
              : `${c.meaningfulTrackCount} of ${result.catalogSize}`
          }
          sub={percent(c.meaningfulTrackPercent, 0)}
        />
        <Stat
          label="Effective breadth"
          value={c.effectiveTrackCount === null ? "Data unavailable" : `${c.effectiveTrackCount.toFixed(1)} tracks`}
          sub="1 / HHI"
        />
        <Stat label="Diversification score" value={scoreOutOf100(c.diversificationScore)} sub="out of 100" />
      </dl>
      {c.diversificationScore !== null ? <ScoreMeter value={c.diversificationScore} label="Diversification" className="mt-4" /> : null}
    </Card>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <dt className="text-[11px] text-[var(--text-muted)]">{label}</dt>
      <dd className="tnum mt-0.5 text-sm font-semibold">{value}</dd>
      {sub ? <p className="text-[10px] text-[var(--text-subtle)]">{sub}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Methodology (expandable)
// ---------------------------------------------------------------------------

export function MethodologyPanel({ result }: { result: ValuationResult }) {
  const [open, setOpen] = useState(false);

  return (
    <Card padded={false}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 p-4 text-left"
      >
        <div>
          <h3 className="text-sm font-semibold">How we calculated your valuation</h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Every step, every formula, every input. Nothing is hidden.
          </p>
        </div>
        <ChevronDown className={cx("h-4 w-4 shrink-0 transition-transform", open && "rotate-180")} aria-hidden="true" />
      </button>

      {open ? (
        <div className="border-t border-[var(--border)] p-4">
          <ol className="space-y-5">
            {result.methodology.map((step) => (
              <li key={step.step} className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)]">
                <span className="mono flex h-6 w-6 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[11px] font-semibold text-[var(--accent)]">
                  {step.step}
                </span>
                <div className="min-w-0">
                  <p className="text-[13px] font-semibold">{step.title}</p>
                  <p className="mono scroll-x mt-1.5 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-3 py-2 text-[11px] leading-relaxed">
                    {step.formula}
                  </p>
                  {step.inputs.length > 0 ? (
                    <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                      {step.inputs.map((inp) => (
                        <div key={inp.label} className="flex items-baseline justify-between gap-3 text-[11px]">
                          <dt className="text-[var(--text-muted)]">{inp.label}</dt>
                          <dd className="tnum font-medium">{inp.value}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  <p className="mt-2 flex items-baseline justify-between gap-3 border-t border-[var(--border)] pt-2 text-xs">
                    <span className="text-[var(--text-muted)]">{step.output.label}</span>
                    <span className="tnum font-semibold">{step.output.value}</span>
                  </p>
                  {step.note ? (
                    <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">{step.note}</p>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Scenario comparison table
// ---------------------------------------------------------------------------

export function ScenarioTable({ result }: { result: ValuationResult }) {
  const names = ["conservative", "base", "optimistic"] as const;
  return (
    <Card padded={false}>
      <div className="p-4">
        <h3 className="text-sm font-semibold">Scenario detail</h3>
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
          Each scenario runs the full pipeline end to end with its own per-stream rate, discount rate and decay curve.
        </p>
      </div>
      <div className="scroll-x">
        <table className="w-full min-w-[680px] border-collapse text-sm">
          <thead>
            <tr className="border-y border-[var(--border)] bg-[var(--surface-2)]">
              <th scope="col" className="px-4 py-2 text-left text-[11px] font-medium text-[var(--text-muted)]">
                Metric
              </th>
              {names.map((n) => (
                <th key={n} scope="col" className="px-4 py-2 text-right text-[11px] font-medium capitalize text-[var(--text-muted)]">
                  {n}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
              ["Revenue per stream", (n: (typeof names)[number]) => `$${result.scenarios[n].assumptions.revenuePerStream.toFixed(5)}`],
              ["Discount rate", (n: (typeof names)[number]) => percent(result.scenarios[n].assumptions.discountRate, 1)],
              ["Decay exponent β", (n: (typeof names)[number]) => result.scenarios[n].assumptions.decayExponent.toFixed(2)],
              ["Annual streams", (n: (typeof names)[number]) => compactNumber(result.scenarios[n].annualStreams)],
              ["Annual gross revenue", (n: (typeof names)[number]) => usd(result.scenarios[n].annualGrossRevenue)],
              ["Annual net revenue", (n: (typeof names)[number]) => usd(result.scenarios[n].annualNetRevenue)],
              [`${result.assumptions.horizonYears}-yr net revenue`, (n: (typeof names)[number]) => usd(result.scenarios[n].tenYearNetRevenue)],
              ["Method A — DCF", (n: (typeof names)[number]) => usd(result.scenarios[n].discountedValue)],
              ["Applied multiple", (n: (typeof names)[number]) => `${result.scenarios[n].appliedMultiple.toFixed(2)}×`],
              ["Method B — multiple", (n: (typeof names)[number]) => usd(result.scenarios[n].multipleValue)],
              ["Method C — velocity", (n: (typeof names)[number]) => usd(result.scenarios[n].velocityValue)],
            ].map(([label, fn], i) => (
              <tr key={i} className="border-b border-[var(--border)]">
                <th scope="row" className="px-4 py-2 text-left text-xs font-normal text-[var(--text-muted)]">
                  {label as string}
                </th>
                {names.map((n) => (
                  <td key={n} className="tnum px-4 py-2 text-right text-xs">
                    {(fn as (n: (typeof names)[number]) => string)(n)}
                  </td>
                ))}
              </tr>
            ))}
            <tr className="bg-[var(--surface-2)]">
              <th scope="row" className="px-4 py-2.5 text-left text-xs font-semibold">
                Blended value
              </th>
              {names.map((n) => (
                <td key={n} className="tnum px-4 py-2.5 text-right text-sm font-semibold">
                  {usd(result.scenarios[n].hybridValue)}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Data sources / freshness
// ---------------------------------------------------------------------------

export function DataSourcesPanel({ result }: { result: ValuationResult }) {
  return (
    <Card>
      <CardHeader
        title="Data sources and freshness"
        subtitle="What each source supplied, what it could not, and when it was fetched."
      />
      <ul className="space-y-3">
        {result.sources.map((s) => (
          <li key={s.id} className="rounded-[var(--radius-sm)] border border-[var(--border)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-semibold">{s.label}</p>
              <ProvenanceBadge provenance={s.provenance} />
              {s.isMock ? <Chip tone="warning">Synthetic</Chip> : null}
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">
              Fetched {relativeTime(s.fetchedAt)} · {dateTime(s.fetchedAt)}
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <div>
                <p className="text-[10px] font-medium text-[var(--positive)]">Supplied</p>
                <p className="mono mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)]">{s.supplies.join(", ")}</p>
              </div>
              <div>
                <p className="text-[10px] font-medium text-[var(--text-subtle)]">Not available from this source</p>
                <p className="mono mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)]">
                  {s.missing.length > 0 ? s.missing.join(", ") : "—"}
                </p>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function Disclaimer() {
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border-strong)] bg-[var(--surface-2)] p-4">
      <p className="text-xs font-semibold">Disclaimer</p>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
        This valuation is an estimate produced by a model. It is <strong>not</strong> a guaranteed market value, a
        formal appraisal, an investment recommendation, or an offer to purchase the catalogue. Spotify does not pay a
        universal fixed amount per stream; actual revenue depends on territory, rights ownership, contracts, licensing
        arrangements, subscription and ad-supported mix, distributors, labels, publishers, taxes and other deductions.
        Figures marked ESTIMATED are modelled rather than observed, and figures marked PROJECTED are forward-looking
        and will differ from actual outcomes. Do not rely on this report as the sole basis for a transaction.
        CatalogValue is not affiliated with, endorsed by, or sponsored by Spotify AB.
      </p>
    </div>
  );
}

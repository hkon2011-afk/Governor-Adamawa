"use client";

import { AlertTriangle, TrendingDown, TrendingUp } from "lucide-react";
import { Card, Chip, ProvenanceBadge, ScoreMeter } from "@/components/ui/primitives";
import { cx, dateTime, percent, relativeTime, usd } from "@/lib/format";
import type { ValuationResult } from "@/lib/valuation/types";

export function ValuationHeadline({ result }: { result: ValuationResult }) {
  const o = result.assumptions.ownership;
  const fullyOwned = o.masterOwnership >= 1 && o.publishingOwnership >= 1;

  return (
    <Card className="overflow-hidden" padded={false}>
      <div className="border-b border-[var(--border)] bg-[var(--surface-2)] px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="eyebrow">Your estimated catalogue value</p>
            <ProvenanceBadge provenance="PROJECTED" />
          </div>
          <p className="text-[11px] text-[var(--text-muted)]">
            Valued {dateTime(result.createdAt)} · data fetched {relativeTime(result.artist.fetchedAt)}
          </p>
        </div>
      </div>

      <div className="px-4 py-6 sm:px-6 sm:py-8">
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          <div>
            <p className="tnum text-[clamp(1.9rem,6vw,3.1rem)] font-semibold leading-none tracking-[-0.025em]">
              {usd(result.headline.low)} <span className="text-[var(--text-subtle)]">–</span> {usd(result.headline.high)}
            </p>
            <p className="tnum mt-3 text-sm text-[var(--text-muted)]">
              Base estimate <span className="font-semibold text-[var(--text)]">{usd(result.headline.base)}</span>
              {" · "}
              {result.assumptions.horizonYears}-year horizon
              {result.assumptions.includeTerminalValue ? " + residual value" : ""}
            </p>

            <div className="mt-5 max-w-sm">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="text-[var(--text-muted)]">Confidence in this estimate</span>
                <span className="tnum font-semibold">{result.headline.confidence}%</span>
              </div>
              <ScoreMeter value={result.headline.confidence} label="Confidence" />
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-subtle)]">
                {confidenceNarrative(result)}
              </p>
            </div>

            <p className="mt-5 text-xs leading-relaxed text-[var(--text-muted)]">
              This is the <strong className="text-[var(--text)]">owner&apos;s economic interest</strong>: the value of
              the cash flows that reach you after your ownership percentages and deal deductions.{" "}
              {fullyOwned
                ? "It currently assumes you own 100% of both master and publishing — change that in Assumptions if you do not."
                : `It assumes you own ${percent(o.masterOwnership)} of the master and ${percent(o.publishingOwnership)} of the publishing.`}
            </p>
          </div>

          <div className="space-y-3">
            <ValueRow
              label="Gross catalogue value"
              hint="100% of the rights, before your distribution, admin and management deductions."
              range={result.grossCatalogValue}
            />
            <ValueRow label="Master rights value" hint="The recording side of the gross value." range={result.masterRightsValue} />
            <ValueRow label="Publishing rights value" hint="The composition side of the gross value." range={result.publishingRightsValue} />
            <ValueRow
              label="Your net economic interest"
              hint="After ownership shares, commissions and any unrecouped advance."
              range={result.ownerEconomicInterest}
              emphasis
            />
          </div>
        </div>

        {result.multiPlatform ? (
          <div className="mt-6 rounded-[var(--radius-sm)] border border-[var(--accent)] bg-[var(--accent-soft)] p-4">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-semibold">Multi-platform valuation</p>
              <Chip tone="accent">Includes your other-DSP revenue</Chip>
            </div>
            <p className="tnum mt-2 text-xl font-semibold">
              {usd(result.multiPlatform.value.low)} – {usd(result.multiPlatform.value.high)}
            </p>
            <p className="tnum mt-1 text-xs text-[var(--text-muted)]">
              Base {usd(result.multiPlatform.value.base)} · Spotify is{" "}
              {percent(result.multiPlatform.spotifyShareOfTotal)} of your total reported digital revenue
            </p>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">{result.multiPlatform.note}</p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function ValueRow({
  label,
  hint,
  range,
  emphasis,
}: {
  label: string;
  hint: string;
  range: { low: number; base: number; high: number };
  emphasis?: boolean;
}) {
  return (
    <div
      className={cx(
        "rounded-[var(--radius-sm)] border px-3.5 py-3",
        emphasis ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--border)] bg-[var(--surface-2)]",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-medium">{label}</p>
        <p className="tnum text-sm font-semibold">{usd(range.base)}</p>
      </div>
      <div className="mt-1 flex items-baseline justify-between gap-3">
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{hint}</p>
        <p className="tnum shrink-0 text-[11px] text-[var(--text-muted)]">
          {usd(range.low, { compact: true })} – {usd(range.high, { compact: true })}
        </p>
      </div>
    </div>
  );
}

function confidenceNarrative(result: ValuationResult): string {
  const c = result.headline.confidence;
  const parts: string[] = [];
  if (result.containsMockData) return "Capped at 30% because this report uses synthetic development data.";
  if (result.streams.dailyProvenance !== "ACTUAL") {
    parts.push("stream volumes are modelled from Spotify's popularity index rather than observed");
  }
  if (result.momentum.historyDays === null) parts.push("no daily history is available to verify trends");
  else if (result.momentum.historyDays < 90) parts.push(`only ${result.momentum.historyDays} days of history are available`);
  if (result.streams.coverage < 0.9) parts.push(`${percent(1 - result.streams.coverage)} of tracks have no usable stream figure`);

  if (parts.length === 0) {
    return c >= 70
      ? "Based on observed stream data with sufficient history to verify the trend."
      : "Based on observed data, though volatility or catalogue characteristics limit precision.";
  }
  return `Limited because ${parts.join(", and ")}.`;
}

export function DriversAndRisks({ result }: { result: ValuationResult }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <div className="mb-3 flex items-center gap-2">
          <TrendingUp className="h-4 w-4 text-[var(--positive)]" aria-hidden="true" />
          <h3 className="text-sm font-semibold">Why this catalogue is valuable</h3>
        </div>
        {result.drivers.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            No value drivers could be identified from the available data.
          </p>
        ) : (
          <ul className="space-y-3">
            {result.drivers.map((d, i) => (
              <li key={i} className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className={cx(
                    "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                    d.magnitude === 3 ? "bg-[var(--positive)]" : d.magnitude === 2 ? "bg-[var(--positive)] opacity-70" : "bg-[var(--positive)] opacity-40",
                  )}
                />
                <div>
                  <p className="text-[13px] font-medium leading-snug">{d.label}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">{d.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <div className="mb-3 flex items-center gap-2">
          <TrendingDown className="h-4 w-4 text-[var(--negative)]" aria-hidden="true" />
          <h3 className="text-sm font-semibold">Risks and limitations</h3>
        </div>
        {result.risks.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">No material risks were flagged by the model.</p>
        ) : (
          <ul className="space-y-3">
            {result.risks.map((d, i) => (
              <li key={i} className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className={cx(
                    "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                    d.magnitude === 3 ? "bg-[var(--negative)]" : d.magnitude === 2 ? "bg-[var(--negative)] opacity-70" : "bg-[var(--negative)] opacity-40",
                  )}
                />
                <div>
                  <p className="text-[13px] font-medium leading-snug">{d.label}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">{d.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export function WarningsBanner({ result }: { result: ValuationResult }) {
  if (result.warnings.length === 0) return null;
  return (
    <div className="rounded-[var(--radius-sm)] border border-[var(--warning)] bg-[var(--warning-soft)] px-4 py-3">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]" aria-hidden="true" />
        <div>
          <p className="text-xs font-semibold">Read before relying on these figures</p>
          <ul className="mt-1.5 space-y-1">
            {result.warnings.map((w, i) => (
              <li key={i} className="text-xs leading-relaxed text-[var(--text)]">
                • {w}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

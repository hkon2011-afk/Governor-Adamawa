"use client";

import { ProvenanceBadge, ScoreMeter } from "@/components/ui/primitives";
import { compactNumber, cx, scoreOutOf100, usd } from "@/lib/format";
import type { Provenance, ValuationResult } from "@/lib/valuation/types";

interface Kpi {
  label: string;
  value: string;
  sub?: string;
  provenance: Provenance;
  meter?: number | null;
  hint?: string;
}

export function KpiRow({ result }: { result: ValuationResult }) {
  const horizon = result.assumptions.horizonYears;

  const kpis: Kpi[] = [
    {
      label: "Catalogue value",
      value: usd(result.headline.base, { compact: true }),
      sub: `${usd(result.headline.low, { compact: true })} – ${usd(result.headline.high, { compact: true })}`,
      provenance: "PROJECTED",
      hint: "Base-case owner economic interest.",
    },
    {
      label: "Annual revenue",
      value: usd(result.revenue.annualNet, { compact: true }),
      sub: `${usd(result.revenue.annualGross, { compact: true })} gross`,
      provenance: "PROJECTED",
      hint: "Next twelve months, net to the owner after deal deductions.",
    },
    {
      label: "Daily streams",
      value: compactNumber(result.streams.daily),
      sub: `${compactNumber(result.streams.monthly)} / month`,
      provenance: result.streams.dailyProvenance,
      hint:
        result.streams.dailyProvenance === "ACTUAL"
          ? "Observed from a connected streaming data source."
          : "Modelled from Spotify's popularity index. The Web API does not publish stream counts.",
    },
    {
      label: `${horizon}-year revenue`,
      value: usd(result.revenue.tenYearNet, { compact: true }),
      sub: "undiscounted, net",
      provenance: "PROJECTED",
      hint: "Sum of projected net revenue across the horizon, before discounting.",
    },
    {
      label: "Momentum",
      value: scoreOutOf100(result.momentum.score),
      sub: result.momentum.label,
      provenance: result.momentum.score === null ? "UNAVAILABLE" : "ESTIMATED",
      meter: result.momentum.score,
      hint: "Weighted 7-, 30- and 90-day stream trends.",
    },
    {
      label: "Catalogue quality",
      value: scoreOutOf100(result.quality.score),
      sub: result.quality.unavailable.length > 0 ? `${result.quality.unavailable.length} inputs unavailable` : "all inputs available",
      provenance: result.quality.score === null ? "UNAVAILABLE" : "ESTIMATED",
      meter: result.quality.score,
      hint: "Scale, diversification, momentum, stability, evergreen share, depth, release consistency and data quality.",
    },
    {
      label: "Confidence",
      value: `${result.headline.confidence}%`,
      sub: result.streams.dailyProvenance === "ACTUAL" ? "observed data" : "modelled data",
      provenance: "ESTIMATED",
      meter: result.headline.confidence,
      hint: "How much weight to place on this valuation, given the data behind it.",
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
      {kpis.map((kpi) => (
        <div key={kpi.label} className="card flex flex-col p-3.5" title={kpi.hint}>
          <div className="flex items-start justify-between gap-1.5">
            <p className="eyebrow leading-tight">{kpi.label}</p>
            <ProvenanceBadge provenance={kpi.provenance} />
          </div>
          <p
            className={cx(
              "tnum mt-2 font-semibold leading-none tracking-tight",
              kpi.value.length > 8 ? "text-lg" : "text-xl",
            )}
          >
            {kpi.value}
          </p>
          {kpi.meter !== undefined ? <ScoreMeter value={kpi.meter} label={kpi.label} className="mt-2" /> : null}
          {kpi.sub ? <p className="tnum mt-1.5 text-[11px] text-[var(--text-muted)]">{kpi.sub}</p> : null}
        </div>
      ))}
    </div>
  );
}

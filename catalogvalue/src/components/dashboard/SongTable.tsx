"use client";

import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Search } from "lucide-react";
import { Sparkline } from "@/components/charts/Charts";
import { Card, Chip, ProvenanceBadge, inputClass } from "@/components/ui/primitives";
import { ageLabel, compactNumber, cx, percent, scoreOutOf100, shortDate, usd, UNAVAILABLE } from "@/lib/format";
import type { TrackFlag, TrackValuation } from "@/lib/valuation/types";

type SortKey =
  | "name"
  | "releaseDate"
  | "dailyStreams"
  | "annualStreams"
  | "annualNetRevenue"
  | "tenYearNetRevenue"
  | "valueBase"
  | "momentumScore"
  | "valueScore"
  | "confidence";

const COLUMNS: { key: SortKey; label: string; align: "left" | "right"; hint?: string }[] = [
  { key: "name", label: "Song", align: "left" },
  { key: "releaseDate", label: "Released", align: "left" },
  { key: "dailyStreams", label: "Daily streams", align: "right" },
  { key: "annualStreams", label: "Annual streams", align: "right", hint: "Current run rate annualised" },
  { key: "annualNetRevenue", label: "Annual revenue", align: "right", hint: "Net to the owner" },
  { key: "tenYearNetRevenue", label: "10-yr revenue", align: "right", hint: "Undiscounted, net" },
  { key: "valueBase", label: "Estimated value", align: "right" },
  { key: "momentumScore", label: "Momentum", align: "right" },
];

type FilterKey = "all" | "meaningful" | "evergreen" | "growing" | "declining" | "estimated" | "flagged";

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "all", label: "All tracks" },
  { key: "meaningful", label: "Revenue-generating" },
  { key: "evergreen", label: "Evergreen" },
  { key: "growing", label: "Growing" },
  { key: "declining", label: "Declining" },
  { key: "estimated", label: "Estimated streams" },
  { key: "flagged", label: "Flagged" },
];

export function SongTable({
  tracks,
  horizonYears,
  onExportCsv,
}: {
  tracks: TrackValuation[];
  horizonYears: number;
  onExportCsv?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("valueBase");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [filter, setFilter] = useState<FilterKey>("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(25);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let rows = tracks;

    if (q) rows = rows.filter((t) => t.name.toLowerCase().includes(q));

    switch (filter) {
      case "meaningful":
        rows = rows.filter((t) => (t.annualNetRevenue ?? 0) > 0 && (t.dailyStreams ?? 0) >= 100);
        break;
      case "evergreen":
        rows = rows.filter((t) => t.flags.includes("EVERGREEN"));
        break;
      case "growing":
        rows = rows.filter((t) => t.momentumScore !== null && t.momentumScore >= 60);
        break;
      case "declining":
        rows = rows.filter((t) => t.momentumScore !== null && t.momentumScore < 42);
        break;
      case "estimated":
        rows = rows.filter((t) => t.streamsProvenance !== "ACTUAL");
        break;
      case "flagged":
        rows = rows.filter((t) => t.flags.some((f) => f === "VIRAL_SPIKE" || f === "HIGH_VOLATILITY" || f === "SEASONAL" || f === "DORMANT"));
        break;
      default:
        break;
    }

    const dir = sortDir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      // Nulls always sink to the bottom regardless of direction — a missing
      // value is not "the smallest value".
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      if (typeof av === "string" && typeof bv === "string") return av.localeCompare(bv) * dir;
      return ((av as number) - (bv as number)) * dir;
    });
  }, [tracks, query, filter, sortKey, sortDir]);

  const visible = filtered.slice(0, limit);

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "name" || key === "releaseDate" ? "asc" : "desc");
    }
  };

  return (
    <Card padded={false}>
      <div className="flex flex-col gap-3 border-b border-[var(--border)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">Individual song valuations</h3>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              {filtered.length} of {tracks.length} tracks
              {filter !== "all" || query ? " matching your filters" : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search songs"
                aria-label="Search songs"
                className={cx(inputClass, "w-44 py-1.5 pl-8 text-xs sm:w-56")}
              />
            </div>
            {onExportCsv ? (
              <button
                type="button"
                onClick={onExportCsv}
                className="rounded-[var(--radius-sm)] border border-[var(--border)] px-2.5 py-1.5 text-xs hover:bg-[var(--surface-2)]"
              >
                Export CSV
              </button>
            ) : null}
          </div>
        </div>

        <div className="scroll-x flex gap-1.5 pb-1">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => {
                setFilter(f.key);
                setLimit(25);
              }}
              aria-pressed={filter === f.key}
              className={cx(
                "shrink-0 rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                filter === f.key
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)]",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="px-4 py-12 text-center">
          <p className="text-sm font-medium">No tracks match</p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">Try a different search term or filter.</p>
        </div>
      ) : (
        <div className="scroll-x">
          <table className="w-full min-w-[880px] border-collapse text-sm">
            <thead>
              <tr className="border-b border-[var(--border)] bg-[var(--surface-2)]">
                <th className="w-8" />
                {COLUMNS.map((col) => {
                  const active = sortKey === col.key;
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      className={cx(
                        "px-3 py-2.5 text-[11px] font-medium",
                        col.align === "right" ? "text-right" : "text-left",
                      )}
                      aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(col.key)}
                        title={col.hint}
                        className={cx(
                          "inline-flex items-center gap-1 transition-colors hover:text-[var(--text)]",
                          active ? "text-[var(--text)]" : "text-[var(--text-muted)]",
                          col.align === "right" && "flex-row-reverse",
                        )}
                      >
                        {col.label}
                        {active ? (
                          sortDir === "asc" ? (
                            <ArrowUp className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <ArrowDown className="h-3 w-3" aria-hidden="true" />
                          )
                        ) : null}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visible.map((t) => {
                const isOpen = expanded === t.trackId;
                return (
                  <TrackRows
                    key={t.trackId}
                    track={t}
                    isOpen={isOpen}
                    horizonYears={horizonYears}
                    onToggle={() => setExpanded(isOpen ? null : t.trackId)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {filtered.length > visible.length ? (
        <div className="border-t border-[var(--border)] p-3 text-center">
          <button
            type="button"
            onClick={() => setLimit((l) => l + 50)}
            className="rounded-[var(--radius-sm)] border border-[var(--border)] px-3 py-1.5 text-xs hover:bg-[var(--surface-2)]"
          >
            Show {Math.min(50, filtered.length - visible.length)} more
          </button>
        </div>
      ) : null}
    </Card>
  );
}

function TrackRows({
  track,
  isOpen,
  horizonYears,
  onToggle,
}: {
  track: TrackValuation;
  isOpen: boolean;
  horizonYears: number;
  onToggle: () => void;
}) {
  const growing = (track.momentumScore ?? 50) >= 50;

  return (
    <>
      <tr className={cx("border-b border-[var(--border)] transition-colors hover:bg-[var(--surface-2)]", isOpen && "bg-[var(--surface-2)]")}>
        <td className="pl-2">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={isOpen}
            aria-label={`${isOpen ? "Hide" : "Show"} details for ${track.name}`}
            className="rounded p-1 text-[var(--text-subtle)] hover:text-[var(--text)]"
          >
            {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
        </td>
        <td className="max-w-[240px] px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium" title={track.name}>
              {track.name}
            </span>
            {track.streamsProvenance !== "ACTUAL" ? <ProvenanceBadge provenance={track.streamsProvenance} /> : null}
          </div>
          {track.flags.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {track.flags.filter((f) => f !== "LOW_DATA").slice(0, 3).map((f) => (
                <FlagChip key={f} flag={f} />
              ))}
            </div>
          ) : null}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-xs text-[var(--text-muted)]">
          {track.releaseDate ? shortDate(track.releaseDate) : UNAVAILABLE}
          <span className="block text-[10px] text-[var(--text-subtle)]">{ageLabel(track.ageYears)}</span>
        </td>
        <td className="tnum whitespace-nowrap px-3 py-2.5 text-right">{compactNumber(track.dailyStreams)}</td>
        <td className="tnum whitespace-nowrap px-3 py-2.5 text-right">{compactNumber(track.annualStreams)}</td>
        <td className="tnum whitespace-nowrap px-3 py-2.5 text-right">{usd(track.annualNetRevenue)}</td>
        <td className="tnum whitespace-nowrap px-3 py-2.5 text-right">{usd(track.tenYearNetRevenue, { compact: true })}</td>
        <td className="tnum whitespace-nowrap px-3 py-2.5 text-right">
          <span className="font-medium">{usd(track.valueBase, { compact: true })}</span>
          <span className="block text-[10px] text-[var(--text-subtle)]">
            {usd(track.valueLow, { compact: true })} – {usd(track.valueHigh, { compact: true })}
          </span>
        </td>
        <td className="px-3 py-2.5">
          <div className="flex items-center justify-end gap-2">
            {track.recentSeries.length > 1 ? <Sparkline values={track.recentSeries} positive={growing} /> : null}
            <span className={cx("tnum w-7 text-right text-xs font-medium", track.momentumScore === null && "text-[var(--text-subtle)]")}>
              {track.momentumScore === null ? "—" : track.momentumScore}
            </span>
          </div>
        </td>
      </tr>

      {isOpen ? (
        <tr className="border-b border-[var(--border)] bg-[var(--surface-2)]">
          <td colSpan={COLUMNS.length + 1} className="px-4 py-4">
            <div className="grid gap-5 lg:grid-cols-3">
              <DetailBlock
                title="Streaming"
                rows={[
                  ["Current daily", compactNumber(track.dailyStreams)],
                  ["7-day average", track.sevenDayAverage === null ? "Insufficient data" : compactNumber(track.sevenDayAverage)],
                  ["30-day average", track.thirtyDayAverage === null ? "Insufficient data" : compactNumber(track.thirtyDayAverage)],
                  ["90-day average", track.ninetyDayAverage === null ? "Insufficient data" : compactNumber(track.ninetyDayAverage)],
                  ["Monthly streams", compactNumber(track.monthlyStreams)],
                  ["Annual streams", compactNumber(track.annualStreams)],
                  ["5-year streams", compactNumber(track.fiveYearStreams)],
                  [`${horizonYears}-year streams`, compactNumber(track.tenYearStreams)],
                  ["Share of catalogue", percent(track.streamShare, 1)],
                ]}
              />
              <DetailBlock
                title="Economics"
                rows={[
                  ["Annual gross revenue", usd(track.annualGrossRevenue)],
                  ["Annual net revenue", usd(track.annualNetRevenue)],
                  [`${horizonYears}-year gross`, usd(track.tenYearGrossRevenue)],
                  [`${horizonYears}-year net`, usd(track.tenYearNetRevenue)],
                  ["Estimated value (low)", usd(track.valueLow)],
                  ["Estimated value (base)", usd(track.valueBase)],
                  ["Estimated value (high)", usd(track.valueHigh)],
                ]}
              />
              <DetailBlock
                title="Scoring and curve"
                rows={[
                  ["Popularity (Spotify)", track.popularity === null ? UNAVAILABLE : `${track.popularity}/100`],
                  ["Momentum", `${scoreOutOf100(track.momentumScore)} · ${track.momentumLabel}`],
                  ["Value score", scoreOutOf100(track.valueScore)],
                  ["Confidence", `${track.confidence}%`],
                  ["Decay exponent β", track.decayProfile.exponent.toFixed(2)],
                  ["Timescale τ", `${track.decayProfile.timescale.toFixed(2)} yrs`],
                  ["Evergreen floor", percent(track.decayProfile.floor, 1)],
                  [
                    "Near-term growth overlay",
                    track.decayProfile.growthOverlay === 0 ? "None" : percent(track.decayProfile.growthOverlay, 1),
                  ],
                ]}
              />
            </div>

            {track.flags.length > 0 ? (
              <div className="mt-4 border-t border-[var(--border)] pt-3">
                <p className="eyebrow mb-2">Why this track is modelled the way it is</p>
                <ul className="space-y-1.5">
                  {track.flags.map((f) => (
                    <li key={f} className="flex flex-wrap items-baseline gap-2 text-xs">
                      <FlagChip flag={f} />
                      <span className="flex-1 leading-relaxed text-[var(--text-muted)]">{FLAG_META[f].detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

function DetailBlock({ title, rows }: { title: string; rows: [string, string][] }) {
  return (
    <div>
      <p className="eyebrow mb-2">{title}</p>
      <dl className="space-y-1">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3 text-xs">
            <dt className="text-[var(--text-muted)]">{k}</dt>
            <dd className="tnum font-medium">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const FLAG_META: Record<TrackFlag, { label: string; tone: "positive" | "negative" | "warning" | "info" | "neutral"; detail: string }> = {
  EVERGREEN: { label: "Evergreen", tone: "positive", detail: "Over three years old and still streaming meaningfully — projected on a slower decay curve." },
  NEW_RELEASE: { label: "New release", tone: "info", detail: "Under six months old; the release spike is expected to fall away, so a steeper early decay is applied." },
  VIRAL_SPIKE: { label: "Viral spike", tone: "negative", detail: "Recent streams are far above the longer-term baseline. The run rate is normalised down rather than extrapolated." },
  SEASONAL: { label: "Seasonal", tone: "warning", detail: "The recent shape resembles a seasonal peak passing, so the current rate may not represent the annual average." },
  HIGH_VOLATILITY: { label: "Volatile", tone: "warning", detail: "Day-to-day streams vary widely, which reduces confidence and steepens the assumed decay." },
  LOW_DATA: { label: "Limited data", tone: "neutral", detail: "No observed daily series, or too short a history to measure a trend." },
  DORMANT: { label: "Dormant", tone: "neutral", detail: "Streaming at or near zero; contributes little to the valuation." },
  ACCELERATING: { label: "Accelerating", tone: "positive", detail: "Both short- and medium-term trends are rising." },
};

function FlagChip({ flag }: { flag: TrackFlag }) {
  const meta = FLAG_META[flag];
  return (
    <Chip tone={meta.tone} title={meta.detail}>
      {meta.label}
    </Chip>
  );
}

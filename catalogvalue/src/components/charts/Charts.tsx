"use client";

/**
 * Chart set for the valuation dashboard.
 *
 * Conventions applied throughout, so the six charts read as one system:
 *   • colours come from the CSS series tokens, so light/dark both work and the
 *     palette stays consistent across every chart
 *   • money is always formatted compactly on axes and in full in tooltips
 *   • a chart with nothing to show renders an explicit empty state explaining
 *     *why* — never an empty grid that looks like a rendering failure
 *   • every chart is inside a container that scrolls rather than forcing the
 *     page to scroll horizontally on a phone
 */

import React from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { compactNumber, usd } from "@/lib/format";
import type { ScenarioName, TrackValuation, ValuationResult } from "@/lib/valuation/types";

const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)", "var(--series-5)", "var(--series-6)"];

const AXIS_STYLE = { fontSize: 11, fill: "var(--axis)" };

function ChartFrame({
  children,
  height = 240,
  minWidth,
}: {
  children: React.ReactElement;
  height?: number;
  minWidth?: number;
}) {
  return (
    <div className="scroll-x -mx-1 px-1">
      <div style={{ minWidth: minWidth ?? undefined, height }}>
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export function ChartEmpty({ message }: { message: string }) {
  return (
    <div className="flex h-[200px] items-center justify-center rounded-[var(--radius-sm)] border border-dashed border-[var(--border-strong)] px-6 text-center">
      <p className="max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">{message}</p>
    </div>
  );
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function TooltipBox({ active, payload, label, formatter }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs shadow-[var(--shadow-md)]">
      <p className="mb-1 font-medium">{label}</p>
      {payload.map((entry: any, i: number) => (
        <p key={i} className="tnum flex items-center gap-2 text-[var(--text-muted)]">
          <span className="inline-block h-2 w-2 rounded-[2px]" style={{ background: entry.color }} />
          <span>{entry.name}:</span>
          <span className="font-medium text-[var(--text)]">{formatter ? formatter(entry.value, entry) : entry.value}</span>
        </p>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. Daily streams trend
// ---------------------------------------------------------------------------

export function DailyStreamsChart({ result }: { result: ValuationResult }) {
  if (!result.dailySeries || result.dailySeries.length === 0) {
    return (
      <ChartEmpty message="No historical daily-stream series is available. The Spotify Web API does not publish stream counts or their history — upload a Spotify for Artists CSV export, or connect a licensed analytics provider, to see this trend." />
    );
  }

  const contributing = result.dailySeriesTrackCount;
  const data = result.dailySeries.map((p) => ({ date: p.date, streams: p.streams, label: p.date.slice(5) }));

  // 7-day trailing average overlay to separate signal from weekday noise.
  const withAvg = data.map((d, i) => {
    const window = data.slice(Math.max(0, i - 6), i + 1);
    return { ...d, avg7: window.reduce((a, w) => a + w.streams, 0) / window.length };
  });

  return (
    <>
      <ChartFrame height={250} minWidth={420}>
        <AreaChart data={withAvg} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="streamsFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--series-1)" stopOpacity={0.28} />
              <stop offset="100%" stopColor="var(--series-1)" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="2 4" vertical={false} />
          <XAxis dataKey="label" tick={AXIS_STYLE} tickLine={false} axisLine={{ stroke: "var(--grid)" }} minTickGap={28} />
          <YAxis tick={AXIS_STYLE} tickLine={false} axisLine={false} tickFormatter={(v) => compactNumber(v)} width={52} />
          <Tooltip content={<TooltipBox formatter={(v: number) => compactNumber(v)} />} />
          <Area type="monotone" dataKey="streams" name="Daily streams" stroke="var(--series-1)" strokeWidth={1.5} fill="url(#streamsFill)" />
          <Line type="monotone" dataKey="avg7" name="7-day average" stroke="var(--series-3)" strokeWidth={2} dot={false} />
        </AreaChart>
      </ChartFrame>
      <p className="mt-2 text-[11px] text-[var(--text-muted)]">
        Aggregated from {contributing} of {result.catalogSize} tracks that have an observed daily series.
      </p>
    </>
  );
}

// ---------------------------------------------------------------------------
// 2. Projected revenue
// ---------------------------------------------------------------------------

export function ProjectionChart({ result }: { result: ValuationResult }) {
  const data = result.scenarios.base.projection.map((p, i) => ({
    label: p.label,
    gross: p.grossRevenue,
    net: p.netRevenue,
    pv: p.presentValue,
    conservative: result.scenarios.conservative.projection[i]?.netRevenue ?? 0,
    optimistic: result.scenarios.optimistic.projection[i]?.netRevenue ?? 0,
  }));

  return (
    <ChartFrame height={260} minWidth={420}>
      <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="label" tick={AXIS_STYLE} tickLine={false} axisLine={{ stroke: "var(--grid)" }} />
        <YAxis tick={AXIS_STYLE} tickLine={false} axisLine={false} tickFormatter={(v) => `$${compactNumber(v)}`} width={58} />
        <Tooltip content={<TooltipBox formatter={(v: number) => usd(v)} />} />
        <Legend wrapperStyle={{ fontSize: 11, paddingTop: 8 }} iconType="plainline" />
        <Area type="monotone" dataKey="optimistic" name="Optimistic net" stroke="var(--series-2)" fill="var(--series-2)" fillOpacity={0.1} strokeWidth={1} strokeDasharray="4 3" />
        <Area type="monotone" dataKey="conservative" name="Conservative net" stroke="var(--series-5)" fill="var(--series-5)" fillOpacity={0.08} strokeWidth={1} strokeDasharray="4 3" />
        <Line type="monotone" dataKey="net" name="Base net revenue" stroke="var(--series-1)" strokeWidth={2.5} dot={false} />
        <Bar dataKey="pv" name="Present value (base)" fill="var(--series-1)" fillOpacity={0.22} barSize={16} />
      </ComposedChart>
    </ChartFrame>
  );
}

// ---------------------------------------------------------------------------
// 3. Revenue by song
// ---------------------------------------------------------------------------

export function RevenueBySongChart({ tracks }: { tracks: TrackValuation[] }) {
  const data = [...tracks]
    .filter((t) => t.annualNetRevenue !== null && t.annualNetRevenue > 0)
    .sort((a, b) => (b.annualNetRevenue ?? 0) - (a.annualNetRevenue ?? 0))
    .slice(0, 12)
    .map((t) => ({
      name: t.name.length > 26 ? `${t.name.slice(0, 25)}…` : t.name,
      revenue: t.annualNetRevenue ?? 0,
      estimated: t.streamsProvenance !== "ACTUAL",
    }));

  if (data.length === 0) {
    return <ChartEmpty message="No track produced a usable revenue figure, so there is nothing to chart." />;
  }

  return (
    <ChartFrame height={Math.max(200, data.length * 26 + 30)} minWidth={380}>
      <BarChart data={data} layout="vertical" margin={{ top: 4, right: 16, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="2 4" horizontal={false} />
        <XAxis type="number" tick={AXIS_STYLE} tickLine={false} axisLine={false} tickFormatter={(v) => `$${compactNumber(v)}`} />
        <YAxis type="category" dataKey="name" tick={{ ...AXIS_STYLE, fontSize: 10 }} tickLine={false} axisLine={false} width={130} />
        <Tooltip content={<TooltipBox formatter={(v: number) => usd(v)} />} cursor={{ fill: "var(--surface-2)" }} />
        <Bar dataKey="revenue" name="Annual net revenue" radius={[0, 3, 3, 0]} barSize={14}>
          {data.map((d, i) => (
            <Cell key={i} fill={d.estimated ? "var(--series-3)" : "var(--series-1)"} />
          ))}
        </Bar>
      </BarChart>
    </ChartFrame>
  );
}

// ---------------------------------------------------------------------------
// 4. Catalogue concentration
// ---------------------------------------------------------------------------

export function ConcentrationChart({ result }: { result: ValuationResult }) {
  const ranked = [...result.tracks]
    .filter((t) => t.streamShare !== null && t.streamShare > 0)
    .sort((a, b) => (b.streamShare ?? 0) - (a.streamShare ?? 0))
    .slice(0, 20);

  if (ranked.length === 0) {
    return <ChartEmpty message="Per-track stream shares are unavailable, so concentration cannot be charted." />;
  }

  let cumulative = 0;
  const data = ranked.map((t, i) => {
    cumulative += (t.streamShare ?? 0) * 100;
    return {
      rank: `#${i + 1}`,
      name: t.name,
      share: (t.streamShare ?? 0) * 100,
      cumulative,
    };
  });

  return (
    <>
      <ChartFrame height={240} minWidth={420}>
        <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="2 4" vertical={false} />
          <XAxis dataKey="rank" tick={AXIS_STYLE} tickLine={false} axisLine={{ stroke: "var(--grid)" }} />
          <YAxis tick={AXIS_STYLE} tickLine={false} axisLine={false} tickFormatter={(v) => `${v}%`} width={40} domain={[0, 100]} />
          <Tooltip
            content={
              <TooltipBox
                formatter={(v: number) => `${v.toFixed(1)}%`}
              />
            }
            cursor={{ fill: "var(--surface-2)" }}
          />
          <Legend wrapperStyle={{ fontSize: 11, paddingTop: 8 }} />
          <ReferenceLine y={80} stroke="var(--series-5)" strokeDasharray="4 4" label={{ value: "80%", fontSize: 10, fill: "var(--axis)", position: "right" }} />
          <Bar dataKey="share" name="Share of streams" fill="var(--series-1)" radius={[3, 3, 0, 0]} barSize={18} />
          <Line type="monotone" dataKey="cumulative" name="Cumulative share" stroke="var(--series-3)" strokeWidth={2} dot={false} />
        </ComposedChart>
      </ChartFrame>
      <p className="mt-2 text-[11px] text-[var(--text-muted)]">
        Tracks ranked by share of catalogue streams. A curve that reaches the 80% line within the first two or three
        bars indicates heavy concentration.
      </p>
    </>
  );
}

// ---------------------------------------------------------------------------
// 5. Scenario comparison
// ---------------------------------------------------------------------------

export function ScenarioChart({ result }: { result: ValuationResult }) {
  const names: ScenarioName[] = ["conservative", "base", "optimistic"];
  const data = names.map((n) => {
    const s = result.scenarios[n];
    return {
      name: n.charAt(0).toUpperCase() + n.slice(1),
      DCF: s.discountedValue,
      Multiple: s.multipleValue,
      Velocity: s.velocityValue,
      Blended: s.hybridValue,
    };
  });

  return (
    <ChartFrame height={250} minWidth={400}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="name" tick={AXIS_STYLE} tickLine={false} axisLine={{ stroke: "var(--grid)" }} />
        <YAxis tick={AXIS_STYLE} tickLine={false} axisLine={false} tickFormatter={(v) => `$${compactNumber(v)}`} width={58} />
        <Tooltip content={<TooltipBox formatter={(v: number) => usd(v)} />} cursor={{ fill: "var(--surface-2)" }} />
        <Legend wrapperStyle={{ fontSize: 11, paddingTop: 8 }} />
        <Bar dataKey="DCF" fill={SERIES[0]} radius={[3, 3, 0, 0]} barSize={22} />
        <Bar dataKey="Multiple" fill={SERIES[1]} radius={[3, 3, 0, 0]} barSize={22} />
        <Bar dataKey="Velocity" fill={SERIES[2]} radius={[3, 3, 0, 0]} barSize={22} />
        <Bar dataKey="Blended" fill={SERIES[3]} radius={[3, 3, 0, 0]} barSize={22} />
      </BarChart>
    </ChartFrame>
  );
}

// ---------------------------------------------------------------------------
// 6. Catalogue age distribution
// ---------------------------------------------------------------------------

export function AgeDistributionChart({ result }: { result: ValuationResult }) {
  const data = result.ageDistribution.map((b) => ({
    bucket: b.bucket,
    tracks: b.trackCount,
    share: b.streamShare === null ? null : b.streamShare * 100,
  }));

  if (data.every((d) => d.tracks === 0)) {
    return <ChartEmpty message="No usable release dates, so the catalogue age profile cannot be built." />;
  }

  return (
    <ChartFrame height={230} minWidth={380}>
      <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="bucket" tick={AXIS_STYLE} tickLine={false} axisLine={{ stroke: "var(--grid)" }} />
        <YAxis yAxisId="left" tick={AXIS_STYLE} tickLine={false} axisLine={false} width={34} allowDecimals={false} />
        <YAxis yAxisId="right" orientation="right" tick={AXIS_STYLE} tickLine={false} axisLine={false} width={40} tickFormatter={(v) => `${v}%`} />
        <Tooltip content={<TooltipBox formatter={(v: number, e: any) => (e?.dataKey === "share" ? `${v?.toFixed(1)}%` : String(v))} />} cursor={{ fill: "var(--surface-2)" }} />
        <Legend wrapperStyle={{ fontSize: 11, paddingTop: 8 }} />
        <Bar yAxisId="left" dataKey="tracks" name="Tracks" fill="var(--series-6)" radius={[3, 3, 0, 0]} barSize={26} />
        <Line yAxisId="right" type="monotone" dataKey="share" name="Share of streams" stroke="var(--series-1)" strokeWidth={2} dot={{ r: 3 }} connectNulls />
      </ComposedChart>
    </ChartFrame>
  );
}

// ---------------------------------------------------------------------------
// Sparkline used inside the song table
// ---------------------------------------------------------------------------

export function Sparkline({ values, positive }: { values: number[]; positive: boolean }) {
  if (values.length < 2) return <span className="text-[10px] text-[var(--text-subtle)]">—</span>;
  const data = values.map((v, i) => ({ i, v }));
  return (
    <div className="h-6 w-20">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
          <Line
            type="monotone"
            dataKey="v"
            stroke={positive ? "var(--positive)" : "var(--negative)"}
            strokeWidth={1.5}
            dot={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

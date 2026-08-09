"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Trash2 } from "lucide-react";
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button, Card, CardHeader, Chip, EmptyState, Skeleton } from "@/components/ui/primitives";
import { compactNumber, cx, dateTime, usd } from "@/lib/format";

interface ReportSummary {
  id: string;
  spotifyArtistId: string;
  artistName: string;
  valueLow: number;
  valueBase: number;
  valueHigh: number;
  confidence: number;
  annualRevenue: number | null;
  dailyStreams: number | null;
  catalogSize: number;
  qualityScore: number | null;
  momentumScore: number | null;
  containsMockData: boolean;
  createdAt: string;
}

export default function ReportsPage() {
  const [reports, setReports] = useState<ReportSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await fetch("/api/reports");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not load your reports.");
      setReports(data.reports);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your reports.");
      setReports([]);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const remove = async (id: string) => {
    setDeleting(id);
    try {
      const res = await fetch(`/api/reports/${id}`, { method: "DELETE" });
      if (res.ok) setReports((r) => (r ?? []).filter((x) => x.id !== id));
    } finally {
      setDeleting(null);
    }
  };

  // Group by artist so the history chart has something meaningful to plot.
  const byArtist = useMemo(() => {
    const map = new Map<string, ReportSummary[]>();
    for (const r of reports ?? []) {
      const list = map.get(r.spotifyArtistId) ?? [];
      list.push(r);
      map.set(r.spotifyArtistId, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return map;
  }, [reports]);

  if (reports === null) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <EmptyState
          title="Sign in to see your saved reports"
          description={error}
          action={
            <div className="flex gap-2">
              <Link href="/login">
                <Button variant="primary">Sign in</Button>
              </Link>
              <Link href="/register">
                <Button>Create account</Button>
              </Link>
            </div>
          }
        />
      </div>
    );
  }

  if (reports.length === 0) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <EmptyState
          title="No saved reports yet"
          description="Run a valuation and press Save to keep it here. Saved reports are immutable snapshots, so they always render exactly as they did on the day you produced them."
          action={
            <Link href="/">
              <Button variant="primary">Value a catalogue</Button>
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Saved reports</h1>
        <p className="mt-1 text-sm text-[var(--text-muted)]">
          {reports.length} report{reports.length === 1 ? "" : "s"} across {byArtist.size} artist
          {byArtist.size === 1 ? "" : "s"}.
        </p>
      </div>

      {[...byArtist.entries()].map(([artistId, list]) => {
        const latest = list[list.length - 1];
        return (
          <Card key={artistId} padded={false}>
            <div className="flex flex-wrap items-start justify-between gap-3 p-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold">{latest.artistName}</h2>
                  {latest.containsMockData ? <Chip tone="warning">Mock data</Chip> : null}
                </div>
                <p className="tnum mt-1 text-xs text-[var(--text-muted)]">
                  Latest {usd(latest.valueBase)} · {list.length} valuation{list.length === 1 ? "" : "s"} on record
                </p>
              </div>
              <Link href={`/valuation?artist=${artistId}`}>
                <Button size="sm">Re-value now</Button>
              </Link>
            </div>

            {list.length > 1 ? (
              <div className="border-t border-[var(--border)] px-4 py-3">
                <p className="eyebrow mb-2">Valuation history</p>
                <div className="h-32">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={list.map((r) => ({
                        date: r.createdAt.slice(0, 10),
                        base: r.valueBase,
                        low: r.valueLow,
                        high: r.valueHigh,
                      }))}
                      margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                    >
                      <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--axis)" }} tickLine={false} axisLine={false} />
                      <YAxis
                        tick={{ fontSize: 10, fill: "var(--axis)" }}
                        tickLine={false}
                        axisLine={false}
                        width={50}
                        tickFormatter={(v) => `$${compactNumber(v)}`}
                      />
                      <Tooltip formatter={(v: number) => usd(v)} contentStyle={{ fontSize: 11 }} />
                      <Line type="monotone" dataKey="high" stroke="var(--series-2)" strokeWidth={1} dot={false} strokeDasharray="3 3" />
                      <Line type="monotone" dataKey="base" stroke="var(--series-1)" strokeWidth={2} dot={{ r: 2 }} />
                      <Line type="monotone" dataKey="low" stroke="var(--series-5)" strokeWidth={1} dot={false} strokeDasharray="3 3" />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
            ) : null}

            <div className="scroll-x border-t border-[var(--border)]">
              <table className="w-full min-w-[720px] border-collapse text-sm">
                <thead>
                  <tr className="bg-[var(--surface-2)]">
                    {["Date", "Value range", "Base", "Annual revenue", "Daily streams", "Quality", "Confidence", ""].map((h) => (
                      <th
                        key={h}
                        scope="col"
                        className={cx(
                          "px-4 py-2 text-[11px] font-medium text-[var(--text-muted)]",
                          h === "Date" ? "text-left" : "text-right",
                        )}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...list].reverse().map((r) => (
                    <tr key={r.id} className="border-t border-[var(--border)]">
                      <td className="px-4 py-2 text-xs">
                        <Link href={`/reports/${r.id}`} className="text-[var(--accent)] underline underline-offset-2">
                          {dateTime(r.createdAt)}
                        </Link>
                      </td>
                      <td className="tnum px-4 py-2 text-right text-xs text-[var(--text-muted)]">
                        {usd(r.valueLow, { compact: true })} – {usd(r.valueHigh, { compact: true })}
                      </td>
                      <td className="tnum px-4 py-2 text-right text-xs font-medium">{usd(r.valueBase)}</td>
                      <td className="tnum px-4 py-2 text-right text-xs">{usd(r.annualRevenue)}</td>
                      <td className="tnum px-4 py-2 text-right text-xs">{compactNumber(r.dailyStreams)}</td>
                      <td className="tnum px-4 py-2 text-right text-xs">{r.qualityScore ?? "—"}</td>
                      <td className="tnum px-4 py-2 text-right text-xs">{r.confidence}%</td>
                      <td className="px-4 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => remove(r.id)}
                          disabled={deleting === r.id}
                          aria-label={`Delete report from ${dateTime(r.createdAt)}`}
                          className="rounded p-1 text-[var(--text-subtle)] hover:text-[var(--negative)] disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        );
      })}

      <Card>
        <CardHeader
          title="Compare artists"
          subtitle="Put several catalogues side by side on value, revenue, quality, momentum and concentration."
        />
        <Link href="/compare">
          <Button>Open comparison</Button>
        </Link>
      </Card>
    </div>
  );
}

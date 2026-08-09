"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button, Callout, Card, CardHeader, Chip, EmptyState, inputClass } from "@/components/ui/primitives";
import { compactNumber, cx, percent, usd } from "@/lib/format";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import type { ValuationResult } from "@/lib/valuation/types";

const MAX_ARTISTS = 4;

export default function ComparePage() {
  const [entries, setEntries] = useState<ValuationResult[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (entries.length >= MAX_ARTISTS) {
      setError(`You can compare up to ${MAX_ARTISTS} catalogues at a time.`);
      return;
    }
    const parsed = parseSpotifyArtistUrl(input);
    if (!parsed.ok || !parsed.artistId) {
      setError(parsed.error);
      return;
    }
    if (entries.some((e2) => e2.artist.spotifyId === parsed.artistId)) {
      setError("That catalogue is already in the comparison.");
      return;
    }

    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/valuation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artistUrl: parsed.artistId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "That catalogue could not be valued.");
      setEntries((prev) => [...prev, data.result as ValuationResult]);
      setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "That catalogue could not be valued.");
    } finally {
      setPending(false);
    }
  };

  const remove = (id: string) => setEntries((prev) => prev.filter((e) => e.artist.spotifyId !== id));

  const chartData = entries.map((r) => ({
    name: r.artist.name.length > 18 ? `${r.artist.name.slice(0, 17)}…` : r.artist.name,
    Low: r.headline.low,
    Base: r.headline.base,
    High: r.headline.high,
  }));

  const ROWS: { label: string; get: (r: ValuationResult) => string; note?: string }[] = [
    { label: "Base valuation", get: (r) => usd(r.headline.base) },
    { label: "Valuation range", get: (r) => `${usd(r.headline.low, { compact: true })} – ${usd(r.headline.high, { compact: true })}` },
    { label: "Confidence", get: (r) => `${r.headline.confidence}%` },
    { label: "Catalogue size", get: (r) => `${r.catalogSize} tracks` },
    { label: "Daily streams", get: (r) => compactNumber(r.streams.daily) },
    { label: "Annual gross revenue", get: (r) => usd(r.revenue.annualGross) },
    { label: "Annual net revenue", get: (r) => usd(r.revenue.annualNet) },
    { label: "Applied multiple", get: (r) => `${r.scenarios.base.appliedMultiple.toFixed(2)}×` },
    { label: "Catalogue quality", get: (r) => (r.quality.score === null ? "Insufficient data" : `${r.quality.score}/100`) },
    { label: "Momentum", get: (r) => (r.momentum.score === null ? "Insufficient data" : `${r.momentum.score}/100 · ${r.momentum.label}`) },
    { label: "Diversification", get: (r) => (r.concentration.diversificationScore === null ? "Insufficient data" : `${r.concentration.diversificationScore}/100`) },
    { label: "Top-1 concentration", get: (r) => percent(r.concentration.top1Percent, 1) },
    { label: "Top-5 concentration", get: (r) => percent(r.concentration.top5Percent, 1) },
    { label: "Revenue-generating tracks", get: (r) => (r.concentration.meaningfulTrackCount === null ? "Data unavailable" : `${r.concentration.meaningfulTrackCount}`) },
    { label: "Stream data basis", get: (r) => r.streams.dailyProvenance },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Compare catalogues</h1>
        <p className="mt-1 text-sm text-[var(--text-muted)]">
          Value up to {MAX_ARTISTS} artists on identical assumptions and put the results side by side.
        </p>
      </div>

      <Card>
        <form onSubmit={add} className="flex flex-col gap-2 sm:flex-row" noValidate>
          <input
            type="text"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              if (error) setError(null);
            }}
            placeholder="https://open.spotify.com/artist/…"
            aria-label="Spotify artist profile URL"
            className={cx(inputClass, "flex-1 py-2.5")}
          />
          <Button type="submit" variant="primary" loading={pending} disabled={entries.length >= MAX_ARTISTS}>
            Add to comparison
          </Button>
        </form>
        {error ? (
          <p role="alert" className="mt-2 text-xs text-[var(--negative)]">
            {error}
          </p>
        ) : null}
        {entries.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {entries.map((e) => (
              <span
                key={e.artist.spotifyId}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-2)] py-1 pl-3 pr-1.5 text-xs"
              >
                {e.artist.name}
                <button
                  type="button"
                  onClick={() => remove(e.artist.spotifyId)}
                  aria-label={`Remove ${e.artist.name}`}
                  className="rounded-full p-0.5 hover:bg-[var(--surface-3)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </Card>

      {entries.length === 0 ? (
        <EmptyState
          title="Nothing to compare yet"
          description="Add a Spotify artist profile URL above. Every catalogue is valued with the same default assumptions, so the comparison is like for like."
        />
      ) : (
        <>
          {entries.some((e) => e.containsMockData) ? (
            <Callout tone="warning">
              At least one catalogue in this comparison uses synthetic development data and is not a real valuation.
            </Callout>
          ) : null}

          <Card>
            <CardHeader title="Valuation range by catalogue" subtitle="Conservative, base and optimistic blended values." />
            <div className="scroll-x">
              <div style={{ minWidth: 380, height: 260 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="2 4" vertical={false} />
                    <XAxis dataKey="name" tick={{ fontSize: 11, fill: "var(--axis)" }} tickLine={false} axisLine={{ stroke: "var(--grid)" }} />
                    <YAxis
                      tick={{ fontSize: 11, fill: "var(--axis)" }}
                      tickLine={false}
                      axisLine={false}
                      width={58}
                      tickFormatter={(v) => `$${compactNumber(v)}`}
                    />
                    <Tooltip formatter={(v: number) => usd(v)} contentStyle={{ fontSize: 11 }} />
                    <Legend wrapperStyle={{ fontSize: 11, paddingTop: 8 }} />
                    <Bar dataKey="Low" fill="var(--series-5)" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="Base" fill="var(--series-1)" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="High" fill="var(--series-2)" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </Card>

          <Card padded={false}>
            <div className="p-4">
              <h2 className="text-sm font-semibold">Side by side</h2>
            </div>
            <div className="scroll-x">
              <table className="w-full min-w-[640px] border-collapse text-sm">
                <thead>
                  <tr className="border-y border-[var(--border)] bg-[var(--surface-2)]">
                    <th scope="col" className="px-4 py-2 text-left text-[11px] font-medium text-[var(--text-muted)]">
                      Metric
                    </th>
                    {entries.map((e) => (
                      <th key={e.artist.spotifyId} scope="col" className="px-4 py-2 text-right text-[11px] font-medium">
                        <span className="block truncate">{e.artist.name}</span>
                        {e.containsMockData ? <Chip tone="warning">Mock</Chip> : null}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {ROWS.map((row) => (
                    <tr key={row.label} className="border-b border-[var(--border)]">
                      <th scope="row" className="px-4 py-2 text-left text-xs font-normal text-[var(--text-muted)]">
                        {row.label}
                      </th>
                      {entries.map((e) => (
                        <td key={e.artist.spotifyId} className="tnum px-4 py-2 text-right text-xs">
                          {row.get(e)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

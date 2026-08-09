"use client";

import { useState } from "react";
import { Check, Download, FileText, Link2, Save } from "lucide-react";
import { Button, Callout, Card, CardHeader, Chip } from "@/components/ui/primitives";
import { KpiRow } from "./KpiRow";
import { DriversAndRisks, ValuationHeadline, WarningsBanner } from "./ValuationHeadline";
import { SongTable } from "./SongTable";
import { AssumptionsPanel, OwnershipSummary, type AssumptionDraft } from "./AssumptionsPanel";
import {
  ConcentrationPanel,
  DataSourcesPanel,
  Disclaimer,
  MethodologyPanel,
  ScenarioTable,
  ScoreBreakdown,
} from "./AnalysisPanels";
import {
  AgeDistributionChart,
  ConcentrationChart,
  DailyStreamsChart,
  ProjectionChart,
  RevenueBySongChart,
  ScenarioChart,
} from "@/components/charts/Charts";
import { compactNumber, percent, usd } from "@/lib/format";
import type { ValuationResult } from "@/lib/valuation/types";

export interface DashboardActions {
  draft: AssumptionDraft;
  setDraft: (d: AssumptionDraft) => void;
  onApply: () => void;
  onReset: () => void;
  applying: boolean;
  dirty: boolean;
  csvName: string | null;
  onCsvSelected: (file: File) => void;
  onCsvCleared: () => void;
  csvError: string | null;
}

export function ValuationDashboard({
  result,
  actions,
  readOnly = false,
}: {
  result: ValuationResult;
  actions?: DashboardActions;
  readOnly?: boolean;
}) {
  return (
    <div className="space-y-5">
      {result.containsMockData ? (
        <Callout tone="warning" title="Synthetic development data">
          This report was generated from mock data so the application can be demonstrated without API credentials. The
          figures are invented and carry no real-world meaning. Confidence is capped at 30%. Configure{" "}
          <span className="mono">SPOTIFY_CLIENT_ID</span> and <span className="mono">SPOTIFY_CLIENT_SECRET</span> to
          value a real catalogue.
        </Callout>
      ) : null}

      <ArtistHeader result={result} readOnly={readOnly} />
      <WarningsBanner result={result} />
      <KpiRow result={result} />
      <ValuationHeadline result={result} />
      <DriversAndRisks result={result} />

      {actions ? <AssumptionsPanel {...actions} /> : null}

      {/* Charts ---------------------------------------------------------- */}
      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Daily streams trend"
            subtitle="Observed daily streams across the catalogue, with a 7-day trailing average."
          />
          <DailyStreamsChart result={result} />
        </Card>
        <Card>
          <CardHeader
            title={`${result.assumptions.horizonYears}-year projected revenue`}
            subtitle="Net revenue under each scenario, with the base case's discounted present value."
          />
          <ProjectionChart result={result} />
        </Card>
        <Card>
          <CardHeader
            title="Annual revenue by song"
            subtitle="Top twelve tracks. Amber bars are tracks whose stream volumes are modelled rather than observed."
          />
          <RevenueBySongChart tracks={result.tracks} />
        </Card>
        <Card>
          <CardHeader title="Catalogue concentration" subtitle="Share of streams by rank, and the cumulative curve." />
          <ConcentrationChart result={result} />
        </Card>
        <Card>
          <CardHeader
            title="Valuation by scenario and method"
            subtitle="Each methodology under conservative, base and optimistic assumptions."
          />
          <ScenarioChart result={result} />
        </Card>
        <Card>
          <CardHeader title="Catalogue age profile" subtitle="Track count by age band, against each band's share of streams." />
          <AgeDistributionChart result={result} />
        </Card>
      </div>

      {/* Analysis -------------------------------------------------------- */}
      <div className="grid gap-4 lg:grid-cols-2">
        <ConcentrationPanel result={result} />
        <Card>
          <CardHeader
            title="Ownership and net position"
            subtitle="How gross catalogue revenue becomes the money that actually reaches you."
          />
          <OwnershipSummary assumptions={result.assumptions} annualGross={result.revenue.annualGross} />
        </Card>
        <ScoreBreakdown
          title="Catalogue quality score"
          subtitle="The weighted composite that selects the revenue multiple."
          result={result.quality}
        />
        <ScoreBreakdown
          title="Streaming momentum score"
          subtitle={
            result.momentum.historyDays === null
              ? "No daily history available — momentum cannot be measured."
              : `Measured across ${result.momentum.historyDays} days of daily observations.`
          }
          result={result.momentum}
        />
        <ScoreBreakdown
          title="Confidence"
          subtitle="How much weight to place on this valuation, given the data behind it."
          result={result.confidence}
        />
        <DataSourcesPanel result={result} />
      </div>

      <ScenarioTable result={result} />
      <MethodologyPanel result={result} />

      <SongTable tracks={result.tracks} horizonYears={result.assumptions.horizonYears} />

      <Disclaimer />
    </div>
  );
}

function ArtistHeader({ result, readOnly }: { result: ValuationResult; readOnly: boolean }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{result.artist.name}</h1>
          {result.containsMockData ? <Chip tone="warning">Mock data</Chip> : null}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]">
          <a
            href={result.artist.externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--accent)] underline underline-offset-2"
          >
            Spotify profile
          </a>
          <span>
            {result.catalogSize} tracks
            {result.excludedTrackCount > 0 ? ` (${result.excludedTrackCount} without stream data)` : ""}
          </span>
          <span>
            {result.artist.followers.value === null
              ? "Followers unavailable"
              : `${compactNumber(result.artist.followers.value)} followers`}
          </span>
          <span>
            {result.artist.monthlyListeners.value === null
              ? "Monthly listeners unavailable"
              : `${compactNumber(result.artist.monthlyListeners.value)} monthly listeners`}
          </span>
          {result.artist.popularity.value !== null ? <span>Popularity {result.artist.popularity.value}/100</span> : null}
        </div>
      </div>
      {!readOnly ? <ExportBar result={result} /> : null}
    </div>
  );
}

export function ExportBar({ result }: { result: ValuationResult }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string } | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const download = async (kind: "csv" | "pdf") => {
    setBusy(kind);
    setMessage(null);
    try {
      const res = await fetch(`/api/export/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Export failed." }));
        throw new Error(err.error ?? "Export failed.");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        res.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] ?? `catalogvalue-report.${kind}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy("save");
    setMessage(null);
    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not save the report.");
      setSaved({ id: data.id });
      setMessage("Saved to your reports.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not save the report.");
    } finally {
      setBusy(null);
    }
  };

  const share = async () => {
    setBusy("share");
    setMessage(null);
    try {
      let id: string | undefined = saved?.id;
      if (!id) {
        const saveRes = await fetch("/api/reports", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ result }),
        });
        const saveData = await saveRes.json();
        if (!saveRes.ok) throw new Error(saveData.error ?? "Sign in to share a report.");
        id = saveData.id as string;
        setSaved({ id });
      }
      const res = await fetch("/api/share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ valuationId: id, expiresInDays: 30 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not create a share link.");
      setShareUrl(data.url);
      try {
        await navigator.clipboard.writeText(data.url);
        setMessage("Share link copied to your clipboard. It expires in 30 days.");
      } catch {
        setMessage("Share link created.");
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not create a share link.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="no-print">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => download("pdf")} loading={busy === "pdf"}>
          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          PDF report
        </Button>
        <Button size="sm" onClick={() => download("csv")} loading={busy === "csv"}>
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          CSV
        </Button>
        <Button size="sm" onClick={save} loading={busy === "save"} disabled={Boolean(saved)}>
          {saved ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
          {saved ? "Saved" : "Save"}
        </Button>
        <Button size="sm" onClick={share} loading={busy === "share"}>
          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
          Share
        </Button>
      </div>
      {message ? (
        <p className="mt-2 max-w-xs text-right text-[11px] text-[var(--text-muted)]" role="status">
          {message}
        </p>
      ) : null}
      {shareUrl ? (
        <p className="mono mt-1 max-w-xs truncate text-right text-[10px] text-[var(--accent)]" title={shareUrl}>
          {shareUrl}
        </p>
      ) : null}
    </div>
  );
}

/** Compact summary used on the compare page and saved-report list. */
export function ValuationSummaryCard({ result }: { result: ValuationResult }) {
  return (
    <Card>
      <p className="text-sm font-semibold">{result.artist.name}</p>
      <p className="tnum mt-2 text-xl font-semibold">{usd(result.headline.base, { compact: true })}</p>
      <p className="tnum text-xs text-[var(--text-muted)]">
        {usd(result.headline.low, { compact: true })} – {usd(result.headline.high, { compact: true })}
      </p>
      <dl className="mt-3 space-y-1 text-xs">
        <Row label="Annual net revenue" value={usd(result.revenue.annualNet)} />
        <Row label="Daily streams" value={compactNumber(result.streams.daily)} />
        <Row label="Quality" value={result.quality.score === null ? "—" : `${result.quality.score}/100`} />
        <Row label="Momentum" value={result.momentum.score === null ? "—" : `${result.momentum.score}/100`} />
        <Row label="Top-1 concentration" value={percent(result.concentration.top1Percent)} />
        <Row label="Confidence" value={`${result.headline.confidence}%`} />
      </dl>
    </Card>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-[var(--text-muted)]">{label}</dt>
      <dd className="tnum font-medium">{value}</dd>
    </div>
  );
}

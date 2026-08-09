"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ValuationDashboard } from "@/components/dashboard/ValuationDashboard";
import { assumptionsToDraft, draftToPayload, type AssumptionDraft } from "@/components/dashboard/AssumptionsPanel";
import { ArtistUrlForm } from "@/components/ArtistUrlForm";
import { Button, Callout, Card, Skeleton } from "@/components/ui/primitives";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import type { ValuationAssumptions, ValuationResult } from "@/lib/valuation/types";

const MAX_CSV_BYTES = 6 * 1024 * 1024;

export function ValuationClient() {
  const params = useSearchParams();
  const artistParam = params.get("artist") ?? "";

  const [result, setResult] = useState<ValuationResult | null>(null);
  const [baseline, setBaseline] = useState<ValuationAssumptions | null>(null);
  const [draft, setDraft] = useState<AssumptionDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [csv, setCsv] = useState<{ name: string; text: string } | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);

  // Guards against a stale response overwriting a newer one when the user
  // re-runs quickly.
  const requestId = useRef(0);

  const run = useCallback(
    async (opts: { assumptions?: Record<string, unknown>; csvText?: string | null; initial: boolean }) => {
      const parsed = parseSpotifyArtistUrl(artistParam);
      if (!parsed.ok || !parsed.artistId) {
        setError(parsed.error ?? "Invalid Spotify artist URL.");
        return;
      }

      const id = ++requestId.current;
      if (opts.initial) setLoading(true);
      else setApplying(true);
      setError(null);

      try {
        const res = await fetch("/api/valuation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            artistUrl: parsed.artistId,
            assumptions: opts.assumptions,
            csv: opts.csvText ?? undefined,
          }),
        });
        const data = await res.json();
        if (id !== requestId.current) return; // superseded
        if (!res.ok) throw new Error(data.error ?? "The valuation could not be completed.");

        const next = data.result as ValuationResult;
        setResult(next);
        setBaseline(next.assumptions);
        setDraft(assumptionsToDraft(next.assumptions));
      } catch (err) {
        if (id !== requestId.current) return;
        setError(err instanceof Error ? err.message : "The valuation could not be completed.");
      } finally {
        if (id === requestId.current) {
          setLoading(false);
          setApplying(false);
        }
      }
    },
    [artistParam],
  );

  useEffect(() => {
    if (!artistParam) return;
    setResult(null);
    setDraft(null);
    setBaseline(null);
    void run({ initial: true });
    // `run` is stable for a given artistParam.
  }, [artistParam, run]);

  const dirty = useMemo(() => {
    if (!draft || !baseline) return false;
    return JSON.stringify(draft) !== JSON.stringify(assumptionsToDraft(baseline));
  }, [draft, baseline]);

  const onCsvSelected = (file: File) => {
    setCsvError(null);
    if (file.size > MAX_CSV_BYTES) {
      setCsvError(`That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 6 MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setCsvError("The file could not be read.");
    reader.onload = () => {
      const text = String(reader.result ?? "");
      setCsv({ name: file.name, text });
      // Re-run immediately: uploading data is an explicit request to use it.
      void run({
        assumptions: draft && baseline ? draftToPayload(draft, baseline) : undefined,
        csvText: text,
        initial: false,
      });
    };
    reader.readAsText(file);
  };

  const onCsvCleared = () => {
    setCsv(null);
    setCsvError(null);
    void run({
      assumptions: draft && baseline ? draftToPayload(draft, baseline) : undefined,
      csvText: null,
      initial: false,
    });
  };

  // --- Render -------------------------------------------------------------

  if (!artistParam) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <h1 className="text-2xl font-semibold tracking-tight">Value a catalogue</h1>
        <p className="mt-2 text-sm text-[var(--text-muted)]">Paste a Spotify artist profile URL to begin.</p>
        <Card className="mt-6">
          <ArtistUrlForm autoFocus />
        </Card>
      </div>
    );
  }

  if (loading) return <LoadingSkeleton />;

  if (error && !result) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <Callout tone="negative" title="The valuation could not be completed">
          {error}
        </Callout>
        <div className="mt-6">
          <Card>
            <ArtistUrlForm />
          </Card>
        </div>
        <p className="mt-4 text-xs text-[var(--text-muted)]">
          If Spotify credentials are not configured on this deployment, only the sample catalogues will work. See the{" "}
          <Link href="/methodology#data" className="text-[var(--accent)] underline underline-offset-2">
            data sources documentation
          </Link>
          .
        </p>
      </div>
    );
  }

  if (!result || !draft || !baseline) return <LoadingSkeleton />;

  return (
    <>
      {error ? (
        <div className="mb-4">
          <Callout tone="negative" title="Re-run failed">
            {error} The figures below are from the previous successful run.
          </Callout>
        </div>
      ) : null}

      <ValuationDashboard
        result={result}
        actions={{
          draft,
          setDraft,
          applying,
          dirty,
          csvName: csv?.name ?? null,
          csvError,
          onCsvSelected,
          onCsvCleared,
          onApply: () => void run({ assumptions: draftToPayload(draft, baseline), csvText: csv?.text ?? null, initial: false }),
          onReset: () => {
            setDraft(assumptionsToDraft(baseline));
          },
        }}
      />
    </>
  );
}

function LoadingSkeleton() {
  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-2">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-4 w-96 max-w-full" />
        </div>
        <Skeleton className="h-8 w-56" />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
        {Array.from({ length: 7 }).map((_, i) => (
          <Skeleton key={i} className="h-[92px]" />
        ))}
      </div>
      <Skeleton className="h-72" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-56" />
        <Skeleton className="h-56" />
      </div>
      <p className="text-center text-xs text-[var(--text-muted)]">
        Fetching the catalogue and running the valuation model…
      </p>
    </div>
  );
}

export function InlineButton({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <Button size="sm" variant="ghost" onClick={onClick}>
      {children}
    </Button>
  );
}

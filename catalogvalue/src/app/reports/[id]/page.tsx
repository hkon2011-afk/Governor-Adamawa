"use client";

import { useEffect, useState, use } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { ValuationDashboard, ExportBar } from "@/components/dashboard/ValuationDashboard";
import { Callout, Skeleton } from "@/components/ui/primitives";
import { dateTime } from "@/lib/format";
import type { ValuationResult } from "@/lib/valuation/types";

export default function SavedReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [result, setResult] = useState<ValuationResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/reports/${id}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Report not found.");
        if (active) setResult(data.report.result);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Report not found.");
      });
    return () => {
      active = false;
    };
  }, [id]);

  if (error) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <Callout tone="negative" title="Report unavailable">
          {error}
        </Callout>
        <Link href="/reports" className="mt-4 inline-block text-xs text-[var(--accent)] underline underline-offset-2">
          Back to saved reports
        </Link>
      </div>
    );
  }

  if (!result) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-40" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="no-print flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/reports"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Saved reports
        </Link>
        <ExportBar result={result} />
      </div>

      <Callout tone="info">
        This is an immutable snapshot taken on {dateTime(result.createdAt)}. It renders exactly as it did then, even if
        the engine&apos;s defaults have changed since. To value this catalogue against today&apos;s data,{" "}
        <Link href={`/valuation?artist=${result.artist.spotifyId}`} className="text-[var(--accent)] underline underline-offset-2">
          run a fresh valuation
        </Link>
        .
      </Callout>

      <ValuationDashboard result={result} readOnly />
    </div>
  );
}

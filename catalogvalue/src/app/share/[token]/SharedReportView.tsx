"use client";

import { ValuationDashboard } from "@/components/dashboard/ValuationDashboard";
import { Callout } from "@/components/ui/primitives";
import { dateTime } from "@/lib/format";
import type { ValuationResult } from "@/lib/valuation/types";

export function SharedReportView({ result, expiresAt }: { result: ValuationResult; expiresAt: string | null }) {
  return (
    <div className="space-y-5">
      <Callout tone="info" title="Shared valuation report">
        You are viewing a read-only snapshot produced on {dateTime(result.createdAt)}.
        {expiresAt ? ` This link expires on ${dateTime(expiresAt)}.` : ""} The figures are estimates produced by a
        model, not a guaranteed market value or an offer to purchase.
      </Callout>
      <ValuationDashboard result={result} readOnly />
    </div>
  );
}

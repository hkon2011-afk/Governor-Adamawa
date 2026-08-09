/**
 * CSV export of a valuation report.
 *
 * Two sections in one file: a key/value summary block, then the per-track
 * table. Cells are escaped for RFC-4180 and, importantly, guarded against
 * spreadsheet formula injection — a track literally named "=cmd|..." must not
 * execute when the file is opened in Excel.
 */

import type { ValuationResult } from "@/lib/valuation/types";

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  // Formula-injection guard: prefix a single quote so spreadsheets treat the
  // cell as text.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function row(cells: unknown[]): string {
  return cells.map(escapeCsvCell).join(",");
}

const n = (v: number | null, dp = 0): string => (v === null ? "Data unavailable" : v.toFixed(dp));

export function valuationToCsv(result: ValuationResult): string {
  const lines: string[] = [];
  const o = result.assumptions.ownership;

  lines.push(row(["CatalogValue — Catalogue Valuation Report"]));
  lines.push(row(["Artist", result.artist.name]));
  lines.push(row(["Spotify profile", result.artist.externalUrl]));
  lines.push(row(["Valuation date (UTC)", result.createdAt]));
  lines.push(row(["Data fetched (UTC)", result.artist.fetchedAt]));
  lines.push(row(["Engine currency", result.headline.currency]));
  lines.push(row([]));

  lines.push(row(["HEADLINE"]));
  lines.push(row(["Metric", "Value", "Basis"]));
  lines.push(row(["Estimated economic interest — low", n(result.headline.low, 2), "PROJECTED"]));
  lines.push(row(["Estimated economic interest — base", n(result.headline.base, 2), "PROJECTED"]));
  lines.push(row(["Estimated economic interest — high", n(result.headline.high, 2), "PROJECTED"]));
  lines.push(row(["Confidence (%)", result.headline.confidence, "ESTIMATED"]));
  lines.push(row(["Gross catalogue value (base)", n(result.grossCatalogValue.base, 2), "PROJECTED"]));
  lines.push(row(["Master rights value (base)", n(result.masterRightsValue.base, 2), "PROJECTED"]));
  lines.push(row(["Publishing rights value (base)", n(result.publishingRightsValue.base, 2), "PROJECTED"]));
  lines.push(row([]));

  lines.push(row(["CATALOGUE METRICS"]));
  lines.push(row(["Metric", "Value", "Basis"]));
  lines.push(row(["Catalogue size (tracks)", result.catalogSize, "ACTUAL"]));
  lines.push(row(["Tracks excluded (no stream data)", result.excludedTrackCount, "ACTUAL"]));
  lines.push(row(["Daily streams", n(result.streams.daily), result.streams.dailyProvenance]));
  lines.push(row(["Monthly streams", n(result.streams.monthly), "PROJECTED"]));
  lines.push(row(["Annual streams", n(result.streams.annual), "PROJECTED"]));
  lines.push(row(["Annual gross revenue", n(result.revenue.annualGross, 2), "PROJECTED"]));
  lines.push(row(["Annual net revenue (owner)", n(result.revenue.annualNet, 2), "PROJECTED"]));
  lines.push(row([`${result.assumptions.horizonYears}-year gross revenue`, n(result.revenue.tenYearGross, 2), "PROJECTED"]));
  lines.push(row([`${result.assumptions.horizonYears}-year net revenue`, n(result.revenue.tenYearNet, 2), "PROJECTED"]));
  lines.push(row(["Momentum score", result.momentum.score ?? "Insufficient data", "ESTIMATED"]));
  lines.push(row(["Catalogue quality score", result.quality.score ?? "Insufficient data", "ESTIMATED"]));
  lines.push(row(["Diversification score", result.concentration.diversificationScore ?? "Insufficient data", "ESTIMATED"]));
  lines.push(row(["Top 1 track share (%)", result.concentration.top1Percent === null ? "Insufficient data" : (result.concentration.top1Percent * 100).toFixed(1), "ESTIMATED"]));
  lines.push(row(["Top 5 track share (%)", result.concentration.top5Percent === null ? "Insufficient data" : (result.concentration.top5Percent * 100).toFixed(1), "ESTIMATED"]));
  lines.push(row(["Top 10 track share (%)", result.concentration.top10Percent === null ? "Insufficient data" : (result.concentration.top10Percent * 100).toFixed(1), "ESTIMATED"]));
  lines.push(row([]));

  lines.push(row(["SCENARIOS"]));
  lines.push(row(["Scenario", "Revenue/stream", "Discount rate", "Annual net revenue", "DCF value", "Multiple value", "Velocity value", "Applied multiple", "Blended value"]));
  for (const key of ["conservative", "base", "optimistic"] as const) {
    const s = result.scenarios[key];
    lines.push(
      row([
        key,
        s.assumptions.revenuePerStream.toFixed(5),
        (s.assumptions.discountRate * 100).toFixed(1) + "%",
        s.annualNetRevenue.toFixed(2),
        s.discountedValue.toFixed(2),
        s.multipleValue.toFixed(2),
        s.velocityValue.toFixed(2),
        s.appliedMultiple.toFixed(2) + "x",
        s.hybridValue.toFixed(2),
      ]),
    );
  }
  lines.push(row([]));

  lines.push(row(["OWNERSHIP ASSUMPTIONS"]));
  lines.push(row(["Master / publishing revenue split", `${(o.masterRevenueShare * 100).toFixed(1)}% / ${(o.publishingRevenueShare * 100).toFixed(1)}%`]));
  lines.push(row(["Master ownership", `${(o.masterOwnership * 100).toFixed(1)}%`]));
  lines.push(row(["Publishing ownership", `${(o.publishingOwnership * 100).toFixed(1)}%`]));
  lines.push(row(["Distribution commission", `${(o.distributionCommission * 100).toFixed(1)}%`]));
  lines.push(row(["Publishing admin fee", `${(o.publishingAdminFee * 100).toFixed(1)}%`]));
  lines.push(row(["Management commission", `${(o.managementCommission * 100).toFixed(1)}%`]));
  lines.push(row(["Unrecouped advance", o.unrecoupedAdvance.toFixed(2)]));
  lines.push(row([]));

  lines.push(row(["TRACKS"]));
  lines.push(
    row([
      "Track",
      "Release date",
      "Age (years)",
      "Popularity",
      "Streams basis",
      "Daily streams",
      "7-day avg",
      "30-day avg",
      "Monthly streams",
      "Annual streams",
      "Annual gross revenue",
      "Annual net revenue",
      `${result.assumptions.horizonYears}-year net revenue`,
      "Estimated value (low)",
      "Estimated value (base)",
      "Estimated value (high)",
      "Stream share (%)",
      "Momentum",
      "Momentum score",
      "Value score",
      "Confidence (%)",
      "Flags",
    ]),
  );

  for (const t of result.tracks) {
    lines.push(
      row([
        t.name,
        t.releaseDate ?? "Data unavailable",
        t.ageYears === null ? "Data unavailable" : t.ageYears.toFixed(2),
        t.popularity ?? "Data unavailable",
        t.streamsProvenance,
        n(t.dailyStreams),
        n(t.sevenDayAverage),
        n(t.thirtyDayAverage),
        n(t.monthlyStreams),
        n(t.annualStreams),
        n(t.annualGrossRevenue, 2),
        n(t.annualNetRevenue, 2),
        n(t.tenYearNetRevenue, 2),
        n(t.valueLow, 2),
        n(t.valueBase, 2),
        n(t.valueHigh, 2),
        t.streamShare === null ? "Data unavailable" : (t.streamShare * 100).toFixed(2),
        t.momentumLabel,
        t.momentumScore ?? "Insufficient data",
        t.valueScore ?? "Insufficient data",
        t.confidence,
        t.flags.join(" | "),
      ]),
    );
  }

  lines.push(row([]));
  lines.push(row(["DATA SOURCES"]));
  lines.push(row(["Source", "Kind", "Basis", "Fetched", "Synthetic"]));
  for (const s of result.sources) {
    lines.push(row([s.label, s.kind, s.provenance, s.fetchedAt, s.isMock ? "YES — mock data" : "no"]));
  }

  lines.push(row([]));
  lines.push(row(["DISCLAIMER"]));
  lines.push(row([DISCLAIMER_TEXT]));

  return lines.join("\r\n");
}

export const DISCLAIMER_TEXT =
  "This valuation is an estimate produced by a model. It is not a guaranteed market value, a formal appraisal, an investment recommendation, or an offer to purchase the catalogue. Spotify does not pay a universal fixed amount per stream; actual revenue depends on territory, rights ownership, contracts, licensing arrangements, subscription and ad-supported mix, distributors, labels, publishers, taxes and other deductions. Figures marked ESTIMATED are modelled, and figures marked PROJECTED are forward-looking and will differ from actual outcomes. Do not rely on this report as the sole basis for a transaction.";

export function csvFilename(result: ValuationResult): string {
  const slug = result.artist.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "catalogue";
  return `catalogvalue-${slug}-${result.createdAt.slice(0, 10)}.csv`;
}

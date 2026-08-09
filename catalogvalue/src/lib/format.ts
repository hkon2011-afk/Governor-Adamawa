/**
 * Display formatting.
 *
 * One rule runs through every function here: a null never becomes a zero. If
 * the engine could not measure something, the UI says "Data unavailable" rather
 * than printing a number that looks measured.
 */

export const UNAVAILABLE = "Data unavailable";
export const INSUFFICIENT = "Insufficient data";

export function usd(value: number | null | undefined, opts: { compact?: boolean; dp?: number } = {}): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return UNAVAILABLE;
  if (opts.compact) return `$${compactNumber(value)}`;
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: opts.dp ?? 0,
    minimumFractionDigits: opts.dp ?? 0,
  });
}

export function compactNumber(value: number | null | undefined, dp?: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return UNAVAILABLE;
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${trim(value / 1e9, dp ?? 2)}B`;
  if (abs >= 1e6) return `${trim(value / 1e6, dp ?? 2)}M`;
  if (abs >= 1e3) return `${trim(value / 1e3, dp ?? 1)}K`;
  return trim(value, dp ?? 0);
}

function trim(value: number, dp: number): string {
  const fixed = value.toFixed(dp);
  return fixed.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

export function integer(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return UNAVAILABLE;
  return Math.round(value).toLocaleString("en-US");
}

export function percent(value: number | null | undefined, dp = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return UNAVAILABLE;
  return `${(value * 100).toFixed(dp)}%`;
}

export function scoreOutOf100(value: number | null | undefined): string {
  if (value === null || value === undefined) return INSUFFICIENT;
  return `${Math.round(value)}`;
}

export function shortDate(iso: string | null | undefined): string {
  if (!iso) return UNAVAILABLE;
  const ts = Date.parse(iso.length === 4 ? `${iso}-01-01` : iso);
  if (Number.isNaN(ts)) return UNAVAILABLE;
  return new Date(ts).toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" });
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return UNAVAILABLE;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return UNAVAILABLE;
  return new Date(ts).toLocaleString("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "3 minutes ago" style freshness label. */
export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return UNAVAILABLE;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return UNAVAILABLE;
  const diff = Date.now() - ts;
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;
  return `${Math.round(months / 12)} year${Math.round(months / 12) === 1 ? "" : "s"} ago`;
}

export function ageLabel(years: number | null | undefined): string {
  if (years === null || years === undefined || !Number.isFinite(years)) return UNAVAILABLE;
  if (years < 1 / 12) return "< 1 month";
  if (years < 1) return `${Math.round(years * 12)} months`;
  return `${years.toFixed(1)} yrs`;
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

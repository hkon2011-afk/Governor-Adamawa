/**
 * The three valuation methodologies and the hybrid that blends them.
 */

import type { MethodResult, MultipleBand, YearProjection } from "./types";

/** Present value of a projected cash-flow series. */
export function discountedCashFlow(cashFlows: number[], discountRate: number): { pv: number; factors: number[] } {
  const factors: number[] = [];
  let pv = 0;
  for (let i = 0; i < cashFlows.length; i++) {
    // Mid-year discounting matches the mid-year convention used when building
    // the projection, and avoids systematically under-valuing year 1.
    const factor = 1 / Math.pow(1 + discountRate, i + 0.5);
    factors.push(factor);
    pv += cashFlows[i] * factor;
  }
  return { pv, factors };
}

/**
 * Residual value beyond the explicit horizon, using a declining perpetuity.
 *
 *     TV = CF_final · (1 + g) / (r - g),  g < 0 < r
 *
 * discounted back to today. Returns 0 when disabled or when the maths would be
 * unstable.
 */
export function terminalValue(
  finalYearCashFlow: number,
  discountRate: number,
  declineRate: number,
  horizonYears: number,
  enabled: boolean,
): number {
  if (!enabled) return 0;
  const g = Math.min(-0.001, declineRate);
  if (discountRate <= g) return 0;
  const raw = (finalYearCashFlow * (1 + g)) / (discountRate - g);
  return raw / Math.pow(1 + discountRate, horizonYears);
}

/**
 * Pick a revenue multiple from the quality-score bands, interpolating linearly
 * within the matched band so a quality of 79 does not sit on the same multiple
 * as a quality of 61.
 */
export function multipleForQuality(
  quality: number | null,
  bands: MultipleBand[],
  adjustment: number,
): { multiple: number; band: MultipleBand } {
  const sorted = [...bands].sort((a, b) => a.minQuality - b.minQuality);
  const fallback = sorted[0];
  // With no quality score we use the bottom of the lowest band — the
  // conservative choice when we cannot assess the catalogue.
  if (quality === null) {
    return { multiple: fallback.low * adjustment, band: fallback };
  }

  let index = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (quality >= sorted[i].minQuality) index = i;
  }
  const band = sorted[index];
  const bandStart = band.minQuality;
  const bandEnd = index + 1 < sorted.length ? sorted[index + 1].minQuality : 100;
  const span = Math.max(1, bandEnd - bandStart);
  const position = Math.min(1, Math.max(0, (quality - bandStart) / span));
  const multiple = (band.low + (band.high - band.low) * position) * adjustment;
  return { multiple, band };
}

export interface HybridInput {
  dcfValue: number;
  multipleValue: number;
  velocityValue: number;
  weights: { dcf: number; multiple: number; velocity: number };
}

export function hybridValue(input: HybridInput): { value: number; methods: MethodResult[] } {
  const raw = input.weights;
  const total = raw.dcf + raw.multiple + raw.velocity;
  const w =
    total > 0
      ? { dcf: raw.dcf / total, multiple: raw.multiple / total, velocity: raw.velocity / total }
      : { dcf: 1 / 3, multiple: 1 / 3, velocity: 1 / 3 };

  const value = input.dcfValue * w.dcf + input.multipleValue * w.multiple + input.velocityValue * w.velocity;

  const methods: MethodResult[] = [
    {
      method: "dcf",
      label: "Discounted future streaming revenue",
      value: input.dcfValue,
      weight: w.dcf,
      explanation:
        "Projects net streaming revenue across the horizon using the catalogue decay curve, then discounts each year back to present value.",
      inputs: {},
    },
    {
      method: "multiple",
      label: "Revenue multiple",
      value: input.multipleValue,
      weight: w.multiple,
      explanation:
        "Applies an illustrative multiple of annualised net revenue, selected from the catalogue quality score.",
      inputs: {},
    },
    {
      method: "velocity",
      label: "Streaming velocity",
      value: input.velocityValue,
      weight: w.velocity,
      explanation:
        "Values the catalogue on its forward twelve-month run rate, adjusted for measured momentum — the view an acquirer takes of what the asset earns next year.",
      inputs: {},
    },
  ];

  return { value, methods };
}

/**
 * Forward-twelve-month revenue × a momentum-adjusted multiple. Deliberately
 * distinct from Method B: it uses next year's projected revenue rather than the
 * trailing run rate, so a growing catalogue scores higher and a shrinking one
 * lower.
 */
export function velocityValue(
  projection: YearProjection[],
  baseMultiple: number,
  momentumScore: number | null,
): number {
  const nextYear = projection[0]?.netRevenue ?? 0;
  // Momentum tilts the multiple by at most ±25%.
  const tilt = momentumScore === null ? 0 : ((momentumScore - 50) / 50) * 0.25;
  return nextYear * baseMultiple * (1 + tilt);
}

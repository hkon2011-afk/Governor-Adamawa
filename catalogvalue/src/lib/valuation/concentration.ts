/**
 * Catalogue concentration risk.
 *
 * A catalogue where one song produces 90% of the streams is a fundamentally
 * different asset from one where twenty songs each produce 5%, even at
 * identical total revenue. This module quantifies that difference.
 */

import type { ConcentrationMetrics } from "./types";
import type { EngineThresholds } from "./config";

export interface ConcentrationInput {
  /** Daily stream figure per track. Nulls are excluded from the calculation. */
  streams: (number | null)[];
}

export function computeConcentration(input: ConcentrationInput, thresholds: EngineThresholds): ConcentrationMetrics {
  const values = input.streams.filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  const trackCount = input.streams.length;

  if (values.length === 0 || trackCount === 0) {
    return {
      top1Percent: null,
      top5Percent: null,
      top10Percent: null,
      meaningfulTrackPercent: null,
      meaningfulTrackCount: null,
      hhi: null,
      effectiveTrackCount: null,
      diversificationScore: null,
      riskLabel: "Insufficient data",
    };
  }

  const sorted = [...values].sort((a, b) => b - a);
  const total = sorted.reduce((a, b) => a + b, 0);

  const share = (n: number) => sorted.slice(0, n).reduce((a, b) => a + b, 0) / total;
  const top1Percent = share(1);
  const top5Percent = share(Math.min(5, sorted.length));
  const top10Percent = share(Math.min(10, sorted.length));

  const meaningfulTrackCount = input.streams.filter(
    (v) => v !== null && v >= thresholds.meaningfulDailyStreams,
  ).length;
  const meaningfulTrackPercent = meaningfulTrackCount / trackCount;

  // Herfindahl-Hirschman Index over stream shares.
  const hhi = sorted.reduce((acc, v) => acc + (v / total) ** 2, 0);
  const effectiveTrackCount = 1 / hhi;

  const diversificationScore = diversificationFromHhi(hhi, sorted.length);

  return {
    top1Percent,
    top5Percent,
    top10Percent,
    meaningfulTrackPercent,
    meaningfulTrackCount,
    hhi,
    effectiveTrackCount,
    diversificationScore,
    riskLabel: riskLabelFromScore(diversificationScore),
  };
}

/**
 * Convert HHI into a 0-100 diversification score.
 *
 * HHI runs from 1/n (perfectly even) to 1 (single track). We normalise against
 * the best achievable value for the catalogue's own size, then temper the
 * result for very small catalogues — five perfectly even tracks is still a
 * concentrated asset in absolute terms, and the score should say so.
 */
export function diversificationFromHhi(hhi: number, trackCount: number): number {
  if (trackCount <= 1) return 0;
  const best = 1 / trackCount;
  const evenness = (1 - hhi) / (1 - best); // 0..1, 1 = perfectly even
  // Absolute breadth: how many effective tracks exist, saturating around 20.
  const effective = 1 / hhi;
  const breadth = Math.min(1, Math.log10(1 + effective) / Math.log10(21));
  const score = 100 * (0.55 * clamp01(evenness) + 0.45 * breadth);
  return Math.round(clamp01(score / 100) * 100);
}

function riskLabelFromScore(score: number): ConcentrationMetrics["riskLabel"] {
  if (score >= 70) return "Low";
  if (score >= 50) return "Moderate";
  if (score >= 30) return "Elevated";
  return "High";
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

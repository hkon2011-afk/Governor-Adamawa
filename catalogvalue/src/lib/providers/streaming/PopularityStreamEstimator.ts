/**
 * Popularity → daily-streams estimator.
 *
 * THIS IS A MODEL, NOT DATA. It exists because the Spotify Web API publishes a
 * 0-100 popularity index but no stream counts, and a valuation has to start
 * from *some* volume figure. Everything it produces is stamped ESTIMATED, is
 * badged as such throughout the UI, and caps the valuation's confidence score
 * (see `EngineThresholds.estimatedDataConfidenceCap`).
 *
 * The moment a real source is connected — a licensed analytics vendor, or the
 * user's own Spotify for Artists CSV export — that source takes precedence and
 * this estimator is not used for the tracks it covers.
 *
 * Model
 * -----
 *     dailyStreams ≈ coefficient · e^(exponent · popularity) · ageDamping(age)
 *
 * The exponential shape reflects that popularity is roughly logarithmic in
 * play volume. The calibration is anchored at popularity 50 ≈ 4k streams/day
 * and popularity 80 ≈ 250k streams/day. Popularity is also recency-weighted by
 * Spotify, so an older track holding a given popularity is running at a lower
 * absolute rate than a new track at the same number — `ageDamping` accounts for
 * that.
 *
 * Accuracy: order-of-magnitude. Treat the low/high multipliers as the real
 * answer and the point estimate as its midpoint.
 */

import type { PopularityModelConfig } from "@/lib/valuation/config";
import { DEFAULT_POPULARITY_MODEL } from "@/lib/valuation/config";
import { trackAgeYears } from "@/lib/valuation/momentum";
import type { CatalogTrack } from "@/lib/valuation/types";
import { metric } from "@/lib/valuation/types";
import type { ProviderDescriptor } from "../types";

export const POPULARITY_MODEL_SOURCE = "CatalogValue popularity model (estimate)";

export function describePopularityEstimator(): ProviderDescriptor {
  return {
    id: "popularity-model",
    label: "CatalogValue popularity model",
    kind: "streaming-history",
    provenance: "ESTIMATED",
    reliability: 0.35,
    supplies: ["track.dailyStreams (estimated)", "track.totalStreams (estimated)"],
    missing: [
      "observed daily stream counts",
      "historical daily series",
      "monthly listeners",
      "save rate",
      "territory split",
    ],
    isMock: false,
  };
}

export interface StreamEstimate {
  daily: number | null;
  dailyLow: number | null;
  dailyHigh: number | null;
  /** Cumulative streams implied by integrating the estimated rate over the track's life. */
  lifetime: number | null;
}

export function estimateDailyStreams(
  popularity: number | null,
  ageYears: number | null,
  config: PopularityModelConfig = DEFAULT_POPULARITY_MODEL,
): StreamEstimate {
  if (popularity === null || !Number.isFinite(popularity)) {
    return { daily: null, dailyLow: null, dailyHigh: null, lifetime: null };
  }
  // Popularity 0 on Spotify means "no meaningful play activity recorded",
  // not "exactly zero streams" — but it gives us no signal to work from, so we
  // report it as no usable estimate rather than inventing a floor.
  if (popularity <= config.noSignalPopularity) {
    return { daily: null, dailyLow: null, dailyHigh: null, lifetime: null };
  }

  const raw = config.coefficient * Math.exp(config.exponent * popularity);
  const damping =
    ageYears === null
      ? 1
      : Math.max(config.minAgeDamping, 1 - config.ageDampingPerYear * Math.max(0, ageYears));
  const daily = raw * damping;

  // Lifetime estimate: integrate a simple decaying rate back to release. A
  // track at rate r today that has been decaying since release has accumulated
  // considerably more than r × ageDays.
  let lifetime: number | null = null;
  if (ageYears !== null && ageYears > 0) {
    // Analytic integral of r · (1 + a/τ)^β over [0, age] with τ=1.1, β=0.9,
    // approximated numerically for robustness.
    const steps = 40;
    const dt = ageYears / steps;
    let acc = 0;
    for (let i = 0; i < steps; i++) {
      const a = ageYears - (i + 0.5) * dt; // age at that point in the past
      const uplift = Math.pow(1 + (ageYears - a) / 1.1, 0.9);
      acc += daily * uplift * dt * 365.25;
    }
    lifetime = acc;
  }

  return {
    daily,
    dailyLow: daily * config.lowMultiplier,
    dailyHigh: daily * config.highMultiplier,
    lifetime,
  };
}

/**
 * Fill in estimated stream figures for any track that does not already have an
 * observed figure. Tracks that already carry ACTUAL data are left untouched.
 */
export function applyPopularityEstimates(
  tracks: CatalogTrack[],
  config: PopularityModelConfig = DEFAULT_POPULARITY_MODEL,
  now: Date = new Date(),
): { tracks: CatalogTrack[]; estimatedCount: number } {
  const observedAt = now.toISOString();
  let estimatedCount = 0;

  const out = tracks.map((track) => {
    if (track.dailyStreams.provenance === "ACTUAL" && track.dailyStreams.value !== null) return track;

    const age = trackAgeYears(track.releaseDate, now);
    const est = estimateDailyStreams(track.popularity.value, age, config);
    if (est.daily === null) {
      return {
        ...track,
        dailyStreams: {
          ...track.dailyStreams,
          note:
            track.popularity.value === null
              ? "No popularity index available for this track, so no stream estimate could be produced."
              : "Spotify reports a popularity of 0 for this track, which gives no usable signal to estimate streams from.",
        },
      };
    }

    estimatedCount++;
    const note =
      `Modelled from a Spotify popularity of ${track.popularity.value}` +
      (age !== null ? ` and a track age of ${age.toFixed(1)} years` : "") +
      `. Plausible range ${Math.round(est.dailyLow ?? 0).toLocaleString("en-US")}–${Math.round(est.dailyHigh ?? 0).toLocaleString("en-US")} streams/day. The Spotify Web API does not publish stream counts.`;

    return {
      ...track,
      dailyStreams: metric(Math.round(est.daily), "ESTIMATED", POPULARITY_MODEL_SOURCE, observedAt, 0.35, note),
      totalStreams:
        est.lifetime === null
          ? track.totalStreams
          : metric(
              Math.round(est.lifetime),
              "ESTIMATED",
              POPULARITY_MODEL_SOURCE,
              observedAt,
              0.25,
              "Integrated from the estimated current rate back to the release date. Wide error bars.",
            ),
    };
  });

  return { tracks: out, estimatedCount };
}

/**
 * Catalogue decay / growth curve.
 *
 * A track's streaming rate is modelled as a retention function of its age:
 *
 *     R(a) = floor + (1 - floor) · (1 + a/τ)^(-β)
 *
 * This is a shifted power law. It falls quickly in the first couple of years
 * after release and then flattens towards an evergreen floor, which matches how
 * recorded-music catalogue actually behaves far better than a constant
 * percentage decay does.
 *
 * The projection for year `y` is expressed *relative to the observed run rate
 * today*, so the multiplier for year y at current age t is R(t + y) / R(t).
 * That means a five-year-old track is already on the flat part of the curve and
 * is not punished as if it had just been released, while a track released last
 * month gets the steep early decline it deserves.
 *
 * On top of the retention curve sits a short-lived growth overlay driven by
 * measured momentum, and a spike-normalisation haircut for run rates that look
 * like transient virality rather than a durable new baseline.
 */

import type { ScenarioAssumptions, TrackFlag } from "./types";

export interface DecayInputs {
  /** Track age in years at valuation date. Null when release date is unknown. */
  ageYears: number | null;
  /** Momentum score 0-100, or null when there is no history to measure. */
  momentumScore: number | null;
  /** Coefficient of variation of the recent daily series, or null. */
  volatility: number | null;
  flags: TrackFlag[];
  /** Catalogue-level artist growth signal, 0-100, or null. */
  artistMomentum: number | null;
}

export interface DecayProfile {
  exponent: number;
  timescale: number;
  floor: number;
  /** Peak proportional uplift applied in year 1 (0 = none). */
  growthOverlay: number;
  /** Multiplier applied to the current run rate before projecting. */
  baselineAdjustment: number;
  /** Years over which the growth overlay fades out. */
  overlayHalfLifeYears: number;
}

/** Retention value at a given age. Always in (0, 1]. */
export function retention(ageYears: number, profile: Pick<DecayProfile, "exponent" | "timescale" | "floor">): number {
  const a = Math.max(0, ageYears);
  const decayed = Math.pow(1 + a / profile.timescale, -profile.exponent);
  return profile.floor + (1 - profile.floor) * decayed;
}

/**
 * Build the decay profile for one track by adjusting the scenario baseline for
 * the track's measured characteristics.
 */
export function buildDecayProfile(
  inputs: DecayInputs,
  scenario: ScenarioAssumptions,
  defaultAgeYears = 2,
): DecayProfile {
  const age = inputs.ageYears ?? defaultAgeYears;
  let exponent = scenario.decayExponent;
  let timescale = scenario.decayTimescale;
  let floor = scenario.evergreenFloor;
  let baselineAdjustment = 1;

  // Evergreen tracks — old, still streaming well — decay far more slowly and
  // hold a much higher long-run floor.
  if (inputs.flags.includes("EVERGREEN")) {
    exponent *= 0.6;
    floor = Math.min(0.6, floor * 3.2);
    timescale *= 1.3;
  }

  // A track already several years old is on the flat part of the curve; the
  // remaining forward decline is gentler than the formula's early slope.
  if (age >= 5) {
    exponent *= 0.8;
  }

  // Brand-new releases fall off a cliff after the release spike.
  if (inputs.flags.includes("NEW_RELEASE")) {
    exponent *= 1.25;
  }

  // Volatile series are less predictable; lean towards faster decay because the
  // observed run rate is more likely to be an unrepresentative high.
  if (inputs.flags.includes("HIGH_VOLATILITY")) {
    exponent *= 1.12;
    floor *= 0.85;
  }

  // Dormant tracks are already at their floor — no further meaningful decline,
  // but no upside either.
  if (inputs.flags.includes("DORMANT")) {
    exponent *= 0.7;
    floor = Math.min(floor, 0.25);
  }

  // Viral spikes are NOT extrapolated. The current run rate is pulled back
  // towards a sustainable baseline before any projection happens, and no growth
  // overlay is applied.
  const isSpike = inputs.flags.includes("VIRAL_SPIKE");
  if (isSpike) {
    baselineAdjustment = scenario.spikeNormalisation;
    exponent *= 1.35;
  }

  // Growth overlay from momentum. Momentum of 50 is neutral; above that we
  // allow a bounded near-term uplift, below it a bounded near-term drag.
  let growthOverlay = 0;
  if (!isSpike && inputs.momentumScore !== null) {
    const normalised = (inputs.momentumScore - 50) / 50; // -1 .. 1
    growthOverlay = normalised * scenario.maxGrowthOverlay;
    // A rising artist lifts the whole catalogue a little.
    if (inputs.artistMomentum !== null) {
      growthOverlay += ((inputs.artistMomentum - 50) / 50) * scenario.maxGrowthOverlay * 0.25;
    }
    growthOverlay = clamp(growthOverlay, -scenario.maxGrowthOverlay, scenario.maxGrowthOverlay);
  }

  return {
    exponent: clamp(exponent, 0.05, 4),
    timescale: clamp(timescale, 0.1, 10),
    floor: clamp(floor, 0, 0.9),
    growthOverlay,
    baselineAdjustment,
    overlayHalfLifeYears: 1.5,
  };
}

/**
 * Year-by-year multipliers applied to the current annualised run rate.
 * Index 0 corresponds to projection year 1.
 */
export function projectionMultipliers(
  profile: DecayProfile,
  currentAgeYears: number | null,
  horizonYears: number,
  defaultAgeYears = 2,
): number[] {
  const t = Math.max(0, currentAgeYears ?? defaultAgeYears);
  const rNow = retention(t, profile);
  const out: number[] = [];
  for (let y = 1; y <= horizonYears; y++) {
    // Mid-year convention: use the retention at the middle of the projection
    // year rather than its endpoint, so year 1 is not already fully decayed.
    const midAge = t + y - 0.5;
    const base = retention(midAge, profile) / rNow;
    const overlay = 1 + profile.growthOverlay * Math.exp(-(y - 1) / profile.overlayHalfLifeYears);
    out.push(Math.max(0, base * overlay));
  }
  return out;
}

export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

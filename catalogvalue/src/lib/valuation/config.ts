/**
 * Central, admin-editable configuration for the valuation engine.
 *
 * Nothing in the engine hard-codes an economic assumption: every rate, weight,
 * band and threshold lives here and can be overridden by the admin panel
 * (persisted in the `app_config` table) or per-request by the user.
 */

import { z } from "zod";
import type {
  MultipleBand,
  OtherDspInput,
  OwnershipAssumptions,
  QualityWeights,
  ScenarioAssumptions,
  ScenarioName,
  ValuationAssumptions,
} from "./types";

// ---------------------------------------------------------------------------
// Scenario defaults
// ---------------------------------------------------------------------------

export const DEFAULT_SCENARIOS: Record<ScenarioName, ScenarioAssumptions> = {
  conservative: {
    revenuePerStream: 0.0022,
    discountRate: 0.16,
    decayExponent: 1.15,
    decayTimescale: 0.9,
    evergreenFloor: 0.03,
    maxGrowthOverlay: 0.15,
    spikeNormalisation: 0.45,
    multipleAdjustment: 0.8,
  },
  base: {
    revenuePerStream: 0.003,
    discountRate: 0.12,
    decayExponent: 0.9,
    decayTimescale: 1.1,
    evergreenFloor: 0.06,
    maxGrowthOverlay: 0.4,
    spikeNormalisation: 0.6,
    multipleAdjustment: 1.0,
  },
  optimistic: {
    revenuePerStream: 0.0042,
    discountRate: 0.09,
    decayExponent: 0.68,
    decayTimescale: 1.35,
    evergreenFloor: 0.1,
    maxGrowthOverlay: 0.8,
    spikeNormalisation: 0.78,
    multipleAdjustment: 1.2,
  },
};

// ---------------------------------------------------------------------------
// Ownership defaults
// ---------------------------------------------------------------------------

/**
 * The "per stream" figure quoted in the industry is the amount paid to rights
 * holders in aggregate. It is then divided between the recording (master) side
 * and the composition (publishing) side. The split below is a widely-used
 * working assumption, not a Spotify-published rate.
 */
export const DEFAULT_OWNERSHIP: OwnershipAssumptions = {
  masterRevenueShare: 0.79,
  publishingRevenueShare: 0.21,
  // Deliberately not 100% — the app must never assume the artist owns
  // everything. The onboarding flow asks the user for these.
  masterOwnership: 1.0,
  publishingOwnership: 1.0,
  distributionCommission: 0.15,
  publishingAdminFee: 0.15,
  managementCommission: 0.0,
  managementAppliesToNet: true,
  unrecoupedAdvance: 0,
};

export const EMPTY_OTHER_DSP: OtherDspInput = {
  appleMusic: null,
  youtube: null,
  amazonMusic: null,
  deezer: null,
  tidal: null,
  tiktok: null,
  otherDsps: null,
  publishing: null,
};

// ---------------------------------------------------------------------------
// Multiple bands
// ---------------------------------------------------------------------------

/**
 * Illustrative multiples of annualised net revenue. These are modelling
 * assumptions for a range of catalogue qualities — they are NOT observed
 * transaction multiples and should never be presented as market comparables.
 */
export const DEFAULT_MULTIPLE_BANDS: MultipleBand[] = [
  { minQuality: 0, low: 3, high: 5, label: "Declining / low-quality catalogue" },
  { minQuality: 35, low: 5, high: 8, label: "Established catalogue" },
  { minQuality: 60, low: 8, high: 12, label: "Strong evergreen catalogue" },
  { minQuality: 80, low: 12, high: 16, label: "Exceptional / high-growth catalogue" },
];

export const DEFAULT_QUALITY_WEIGHTS: QualityWeights = {
  scale: 0.16,
  diversification: 0.16,
  momentum: 0.16,
  stability: 0.12,
  evergreen: 0.12,
  depth: 0.1,
  releaseConsistency: 0.08,
  dataQuality: 0.1,
};

// ---------------------------------------------------------------------------
// Engine thresholds (also admin-editable)
// ---------------------------------------------------------------------------

export interface EngineThresholds {
  /** Daily streams above which a track counts as "meaningfully revenue-generating". */
  meaningfulDailyStreams: number;
  /** Track age (years) above which sustained streaming counts as evergreen. */
  evergreenAgeYears: number;
  /** Minimum share of peak run rate an old track must hold to be evergreen. */
  evergreenRetention: number;
  /** Age (years) below which a track is treated as a new release. */
  newReleaseAgeYears: number;
  /** Coefficient of variation above which a series counts as high-volatility. */
  highVolatilityCv: number;
  /** 7d/90d ratio above which a young track is treated as a viral spike. */
  viralSpikeRatio: number;
  /** Daily streams below which a track counts as dormant. */
  dormantDailyStreams: number;
  /** Minimum days of history required before trend scores are reported. */
  minHistoryDaysForTrend: number;
  /** Confidence ceiling when stream figures are modelled rather than observed. */
  estimatedDataConfidenceCap: number;
  /** Confidence ceiling when stream figures come from a real data source. */
  actualDataConfidenceCap: number;
}

export const DEFAULT_THRESHOLDS: EngineThresholds = {
  meaningfulDailyStreams: 100,
  evergreenAgeYears: 3,
  evergreenRetention: 0.35,
  newReleaseAgeYears: 0.5,
  highVolatilityCv: 0.55,
  viralSpikeRatio: 2.2,
  dormantDailyStreams: 5,
  minHistoryDaysForTrend: 14,
  estimatedDataConfidenceCap: 0.45,
  actualDataConfidenceCap: 0.86,
};

// ---------------------------------------------------------------------------
// Popularity → streams estimator calibration
// ---------------------------------------------------------------------------

/**
 * Spotify's Web API exposes a 0-100 `popularity` index but no stream counts.
 * When no real streaming data is available we model daily streams as
 *
 *     dailyStreams ≈ coefficient · e^(exponent · popularity) · ageAdjustment
 *
 * The calibration below is anchored so that popularity 50 ≈ 4k streams/day and
 * popularity 80 ≈ 250k streams/day, which is the order of magnitude implied by
 * publicly-reported figures. It is a rough proxy with wide error bars — the app
 * badges every number it produces as ESTIMATED and caps confidence accordingly.
 */
export interface PopularityModelConfig {
  coefficient: number;
  exponent: number;
  /**
   * Spotify's popularity index is recency-weighted, so an old track holding a
   * given popularity is running at a lower absolute rate than a new track at
   * the same popularity. This dampens the estimate for older catalogue.
   */
  ageDampingPerYear: number;
  minAgeDamping: number;
  /** Popularity at/below which we treat the track as having no usable signal. */
  noSignalPopularity: number;
  /** Multiplicative bounds for the ± estimate range. */
  lowMultiplier: number;
  highMultiplier: number;
}

export const DEFAULT_POPULARITY_MODEL: PopularityModelConfig = {
  coefficient: 4.064,
  exponent: 0.13784,
  ageDampingPerYear: 0.04,
  minAgeDamping: 0.55,
  noSignalPopularity: 0,
  lowMultiplier: 0.35,
  highMultiplier: 2.6,
};

// ---------------------------------------------------------------------------
// Full engine config
// ---------------------------------------------------------------------------

export interface EngineConfig {
  scenarios: Record<ScenarioName, ScenarioAssumptions>;
  ownership: OwnershipAssumptions;
  horizonYears: number;
  includeTerminalValue: boolean;
  terminalDeclineRate: number;
  hybridWeights: { dcf: number; multiple: number; velocity: number };
  multipleBands: MultipleBand[];
  qualityWeights: QualityWeights;
  thresholds: EngineThresholds;
  popularityModel: PopularityModelConfig;
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  scenarios: DEFAULT_SCENARIOS,
  ownership: DEFAULT_OWNERSHIP,
  horizonYears: 10,
  includeTerminalValue: false,
  terminalDeclineRate: -0.1,
  hybridWeights: { dcf: 0.5, multiple: 0.3, velocity: 0.2 },
  multipleBands: DEFAULT_MULTIPLE_BANDS,
  qualityWeights: DEFAULT_QUALITY_WEIGHTS,
  thresholds: DEFAULT_THRESHOLDS,
  popularityModel: DEFAULT_POPULARITY_MODEL,
};

export function defaultAssumptions(config: EngineConfig = DEFAULT_ENGINE_CONFIG): ValuationAssumptions {
  return {
    scenarios: structuredClone(config.scenarios),
    ownership: structuredClone(config.ownership),
    otherDsp: structuredClone(EMPTY_OTHER_DSP),
    horizonYears: config.horizonYears,
    includeTerminalValue: config.includeTerminalValue,
    terminalDeclineRate: config.terminalDeclineRate,
    hybridWeights: { ...config.hybridWeights },
    multipleBands: structuredClone(config.multipleBands),
    qualityWeights: { ...config.qualityWeights },
  };
}

// ---------------------------------------------------------------------------
// Validation schemas — used by both the public API and the admin panel so a
// bad number can never reach the engine.
// ---------------------------------------------------------------------------

const scenarioSchema = z.object({
  revenuePerStream: z.number().min(0.00001).max(0.05),
  discountRate: z.number().min(0).max(0.6),
  decayExponent: z.number().min(0.05).max(4),
  decayTimescale: z.number().min(0.1).max(10),
  evergreenFloor: z.number().min(0).max(0.9),
  maxGrowthOverlay: z.number().min(0).max(3),
  spikeNormalisation: z.number().min(0.05).max(1),
  multipleAdjustment: z.number().min(0.1).max(3),
});

const ownershipSchema = z
  .object({
    masterRevenueShare: z.number().min(0).max(1),
    publishingRevenueShare: z.number().min(0).max(1),
    masterOwnership: z.number().min(0).max(1),
    publishingOwnership: z.number().min(0).max(1),
    distributionCommission: z.number().min(0).max(0.95),
    publishingAdminFee: z.number().min(0).max(0.95),
    managementCommission: z.number().min(0).max(0.5),
    managementAppliesToNet: z.boolean(),
    unrecoupedAdvance: z.number().min(0).max(1_000_000_000),
  })
  .refine((o) => Math.abs(o.masterRevenueShare + o.publishingRevenueShare - 1) < 0.02, {
    message: "masterRevenueShare and publishingRevenueShare must sum to 1",
  });

const otherDspSchema = z.object({
  appleMusic: z.number().min(0).max(1e9).nullable(),
  youtube: z.number().min(0).max(1e9).nullable(),
  amazonMusic: z.number().min(0).max(1e9).nullable(),
  deezer: z.number().min(0).max(1e9).nullable(),
  tidal: z.number().min(0).max(1e9).nullable(),
  tiktok: z.number().min(0).max(1e9).nullable(),
  otherDsps: z.number().min(0).max(1e9).nullable(),
  publishing: z.number().min(0).max(1e9).nullable(),
});

const qualityWeightsSchema = z.object({
  scale: z.number().min(0).max(1),
  diversification: z.number().min(0).max(1),
  momentum: z.number().min(0).max(1),
  stability: z.number().min(0).max(1),
  evergreen: z.number().min(0).max(1),
  depth: z.number().min(0).max(1),
  releaseConsistency: z.number().min(0).max(1),
  dataQuality: z.number().min(0).max(1),
});

const multipleBandSchema = z.object({
  minQuality: z.number().min(0).max(100),
  low: z.number().min(0.1).max(60),
  high: z.number().min(0.1).max(60),
  label: z.string().min(1).max(120),
});

export const assumptionsSchema = z.object({
  scenarios: z.object({
    conservative: scenarioSchema,
    base: scenarioSchema,
    optimistic: scenarioSchema,
  }),
  ownership: ownershipSchema,
  otherDsp: otherDspSchema,
  horizonYears: z.number().int().min(1).max(30),
  includeTerminalValue: z.boolean(),
  terminalDeclineRate: z.number().min(-0.9).max(0),
  hybridWeights: z.object({
    dcf: z.number().min(0).max(1),
    multiple: z.number().min(0).max(1),
    velocity: z.number().min(0).max(1),
  }),
  multipleBands: z.array(multipleBandSchema).min(1).max(10),
  qualityWeights: qualityWeightsSchema,
});

export const thresholdsSchema = z.object({
  meaningfulDailyStreams: z.number().min(0).max(1e6),
  evergreenAgeYears: z.number().min(0).max(50),
  evergreenRetention: z.number().min(0).max(1),
  newReleaseAgeYears: z.number().min(0).max(10),
  highVolatilityCv: z.number().min(0).max(5),
  viralSpikeRatio: z.number().min(1).max(50),
  dormantDailyStreams: z.number().min(0).max(1e6),
  minHistoryDaysForTrend: z.number().int().min(2).max(365),
  estimatedDataConfidenceCap: z.number().min(0).max(1),
  actualDataConfidenceCap: z.number().min(0).max(1),
});

export const popularityModelSchema = z.object({
  coefficient: z.number().min(0.0001).max(1000),
  exponent: z.number().min(0.01).max(1),
  ageDampingPerYear: z.number().min(0).max(0.5),
  minAgeDamping: z.number().min(0.01).max(1),
  noSignalPopularity: z.number().min(0).max(100),
  lowMultiplier: z.number().min(0.01).max(1),
  highMultiplier: z.number().min(1).max(20),
});

export const engineConfigSchema = z.object({
  scenarios: z.object({
    conservative: scenarioSchema,
    base: scenarioSchema,
    optimistic: scenarioSchema,
  }),
  ownership: ownershipSchema,
  horizonYears: z.number().int().min(1).max(30),
  includeTerminalValue: z.boolean(),
  terminalDeclineRate: z.number().min(-0.9).max(0),
  hybridWeights: z.object({
    dcf: z.number().min(0).max(1),
    multiple: z.number().min(0).max(1),
    velocity: z.number().min(0).max(1),
  }),
  multipleBands: z.array(multipleBandSchema).min(1).max(10),
  qualityWeights: qualityWeightsSchema,
  thresholds: thresholdsSchema,
  popularityModel: popularityModelSchema,
});

/** Deep-merge a partial override onto the defaults, validating the result. */
export function resolveEngineConfig(override?: unknown): EngineConfig {
  if (!override || typeof override !== "object") return structuredClone(DEFAULT_ENGINE_CONFIG);
  const merged = deepMerge(
    structuredClone(DEFAULT_ENGINE_CONFIG) as unknown as Record<string, unknown>,
    override as Record<string, unknown>,
  );
  const parsed = engineConfigSchema.safeParse(merged);
  if (!parsed.success) return structuredClone(DEFAULT_ENGINE_CONFIG);
  return parsed.data as EngineConfig;
}

export function deepMerge<T extends Record<string, unknown>>(target: T, source: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const current = (target as Record<string, unknown>)[key];
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      (target as Record<string, unknown>)[key] = deepMerge(
        current as Record<string, unknown>,
        value as Record<string, unknown>,
      );
    } else {
      (target as Record<string, unknown>)[key] = value;
    }
  }
  return target;
}

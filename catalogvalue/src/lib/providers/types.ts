/**
 * Data-provider contracts.
 *
 * The valuation engine never talks to a vendor directly. It consumes a
 * `CatalogSnapshot`, and the providers below are the only things that know how
 * that snapshot gets populated. Adding Chartmetric, Songstats or Soundcharts
 * later means writing one class against `StreamingHistoryProvider` and
 * registering it — the engine, the API and the UI are untouched.
 *
 * What each provider is and is NOT able to supply is declared explicitly in
 * `describe()`, and that declaration is surfaced in the UI's data-sources panel
 * so users can see exactly which numbers are observed and which are modelled.
 */

import type {
  ArtistProfile,
  CatalogTrack,
  DataSourceRecord,
  DailyStreamPoint,
  Provenance,
} from "@/lib/valuation/types";

export interface ProviderDescriptor {
  id: string;
  label: string;
  kind: DataSourceRecord["kind"];
  /**
   * Provenance the assembly layer stamps onto every metric this provider
   * supplies. A licensed analytics feed is ACTUAL; the popularity model is
   * ESTIMATED. This is what drives the ACTUAL/ESTIMATED badges in the UI.
   */
  provenance: Provenance;
  /** 0-1 reliability weight applied to this provider's metrics. */
  reliability: number;
  /** Metric keys this provider can supply. */
  supplies: string[];
  /** Metric keys this provider explicitly cannot supply. */
  missing: string[];
  isMock: boolean;
  /** Docs/marketing URL for the underlying source, shown in the UI. */
  docsUrl?: string;
}

/** Catalogue metadata: artist profile + track list. */
export interface CatalogDataProvider {
  describe(): ProviderDescriptor;
  isConfigured(): boolean;
  getArtist(artistId: string): Promise<ArtistProfile>;
  /**
   * Full track list for the artist. Implementations should de-duplicate across
   * albums/singles/compilations, because the same recording routinely appears
   * on several releases and double counting it would inflate the valuation.
   */
  getTracks(artistId: string, options?: { limit?: number }): Promise<CatalogTrack[]>;
}

export interface TrackStreamData {
  trackId: string;
  dailyStreams: number | null;
  totalStreams: number | null;
  history: DailyStreamPoint[];
}

/**
 * Real streaming figures. Spotify's public API does not provide these, so this
 * is deliberately a separate interface — implemented by licensed analytics
 * vendors, or by the user's own Spotify for Artists CSV export.
 */
export interface StreamingHistoryProvider {
  describe(): ProviderDescriptor;
  isConfigured(): boolean;
  /**
   * Returns observed stream data keyed by track ID. Tracks the provider has no
   * data for must simply be absent from the map — never zero-filled.
   */
  getStreamData(
    artistId: string,
    tracks: CatalogTrack[],
  ): Promise<Map<string, TrackStreamData>>;
}

export interface MarketBenchmarks {
  /** Observed/published per-stream payout benchmarks, if a source is wired in. */
  revenuePerStream: { low: number; base: number; high: number } | null;
  /** Discount-rate benchmark for catalogue transactions. */
  discountRate: number | null;
  /** Observed transaction multiples, when a licensed source supplies them. */
  transactionMultiples: { low: number; base: number; high: number } | null;
  asOf: string | null;
}

export interface MarketDataProvider {
  describe(): ProviderDescriptor;
  isConfigured(): boolean;
  getBenchmarks(): Promise<MarketBenchmarks>;
}

export interface SocialSignals {
  tiktokMonthlyVideoCount: number | null;
  youtubeMonthlyViews: number | null;
  instagramFollowers: number | null;
  /** 0-100 composite, only when the provider can compute one. */
  momentumScore: number | null;
  asOf: string | null;
}

export interface SocialDataProvider {
  describe(): ProviderDescriptor;
  isConfigured(): boolean;
  getSignals(artistId: string): Promise<SocialSignals>;
}

/** Thrown by providers for conditions the UI should render as a clean message. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_CONFIGURED"
      | "NOT_FOUND"
      | "RATE_LIMITED"
      | "UPSTREAM_ERROR"
      | "AUTH_ERROR"
      | "INVALID_INPUT",
    readonly status = 502,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

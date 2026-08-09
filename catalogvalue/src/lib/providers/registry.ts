/**
 * Provider registry + catalogue assembly.
 *
 * This is the only place that decides *where* data comes from. Everything
 * downstream — the engine, the API routes, the UI — consumes the assembled
 * `CatalogSnapshot` and neither knows nor cares which vendor produced it.
 *
 * To add a real streaming-data vendor:
 *   1. implement `StreamingHistoryProvider` under providers/streaming/
 *   2. add a case to `resolveStreamingProvider()`
 *   3. set STREAMING_HISTORY_PROVIDER=<your-id> in the environment
 * Nothing else changes.
 */

import { metric, type CatalogSnapshot, type CatalogTrack, type DataSourceRecord } from "@/lib/valuation/types";
import type { PopularityModelConfig } from "@/lib/valuation/config";
import { DEFAULT_POPULARITY_MODEL } from "@/lib/valuation/config";
import { SpotifyDataProvider } from "./spotify/SpotifyDataProvider";
import { MockCatalogProvider, MockStreamingProvider } from "./mock/MockProviders";
import { CsvStreamingProvider, type CsvRow } from "./streaming/CsvStreamingProvider";
import { applyPopularityEstimates, describePopularityEstimator } from "./streaming/PopularityStreamEstimator";
import {
  ProviderError,
  type CatalogDataProvider,
  type MarketDataProvider,
  type SocialDataProvider,
  type StreamingHistoryProvider,
} from "./types";

// ---------------------------------------------------------------------------
// Environment-driven resolution
// ---------------------------------------------------------------------------

export interface ProviderEnv {
  catalogProvider: string;
  streamingProvider: string;
  socialProvider: string;
  spotifyClientId: string;
  spotifyClientSecret: string;
  spotifyMarket: string;
  streamingApiKey: string;
  socialApiKey: string;
}

export function readProviderEnv(env: NodeJS.ProcessEnv = process.env): ProviderEnv {
  return {
    catalogProvider: (env.CATALOG_DATA_PROVIDER ?? "auto").toLowerCase(),
    streamingProvider: (env.STREAMING_HISTORY_PROVIDER ?? "auto").toLowerCase(),
    socialProvider: (env.SOCIAL_DATA_PROVIDER ?? "none").toLowerCase(),
    spotifyClientId: env.SPOTIFY_CLIENT_ID ?? "",
    spotifyClientSecret: env.SPOTIFY_CLIENT_SECRET ?? "",
    spotifyMarket: env.SPOTIFY_MARKET ?? "US",
    streamingApiKey: env.STREAMING_HISTORY_API_KEY ?? "",
    socialApiKey: env.SOCIAL_DATA_API_KEY ?? "",
  };
}

export function resolveCatalogProvider(env: ProviderEnv = readProviderEnv()): CatalogDataProvider {
  const hasSpotify = Boolean(env.spotifyClientId && env.spotifyClientSecret);

  if (env.catalogProvider === "mock") return new MockCatalogProvider();
  if (env.catalogProvider === "spotify" || (env.catalogProvider === "auto" && hasSpotify)) {
    if (!hasSpotify) {
      throw new ProviderError(
        "CATALOG_DATA_PROVIDER is set to spotify but SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are missing.",
        "NOT_CONFIGURED",
        503,
      );
    }
    return new SpotifyDataProvider({
      clientId: env.spotifyClientId,
      clientSecret: env.spotifyClientSecret,
      market: env.spotifyMarket,
    });
  }
  return new MockCatalogProvider();
}

export function resolveStreamingProvider(env: ProviderEnv = readProviderEnv()): StreamingHistoryProvider | null {
  switch (env.streamingProvider) {
    case "mock":
      return new MockStreamingProvider();
    case "none":
      return null;
    case "auto":
      // In auto mode we only use mock history when the catalogue itself is
      // mock; against real Spotify data we would rather report "no history"
      // than pair real metadata with invented streams.
      return env.catalogProvider === "mock" ||
        (env.catalogProvider === "auto" && !(env.spotifyClientId && env.spotifyClientSecret))
        ? new MockStreamingProvider()
        : null;
    // case "songstats":   return new SongstatsProvider({ apiKey: env.streamingApiKey });
    // case "chartmetric": return new ChartmetricProvider({ apiKey: env.streamingApiKey });
    // case "soundcharts": return new SoundchartsProvider({ apiKey: env.streamingApiKey });
    default:
      return null;
  }
}

export function resolveMarketProvider(_env: ProviderEnv = readProviderEnv()): MarketDataProvider | null {
  // No licensed market-data source is wired in. The engine falls back to the
  // admin-configured assumptions and labels them as assumptions, rather than
  // implying they are observed market benchmarks.
  return null;
}

export function resolveSocialProvider(_env: ProviderEnv = readProviderEnv()): SocialDataProvider | null {
  return null;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export interface BuildSnapshotOptions {
  artistId: string;
  env?: ProviderEnv;
  /** Rows from a user CSV upload; when present these take precedence. */
  csvRows?: CsvRow[];
  maxTracks?: number;
  popularityModel?: PopularityModelConfig;
  catalogProvider?: CatalogDataProvider;
  streamingProvider?: StreamingHistoryProvider | null;
  now?: Date;
}

export async function buildCatalogSnapshot(options: BuildSnapshotOptions): Promise<CatalogSnapshot> {
  const env = options.env ?? readProviderEnv();
  const now = options.now ?? new Date();
  const catalogProvider = options.catalogProvider ?? resolveCatalogProvider(env);

  // Streaming sources are layered in priority order rather than one replacing
  // another. A user who uploads a CSV covering three of their forty tracks
  // should get observed data for those three and keep whatever the configured
  // provider knows about the other thirty-seven — not lose it.
  const streamingProviders: StreamingHistoryProvider[] = [];
  if (options.csvRows && options.csvRows.length > 0) {
    streamingProviders.push(new CsvStreamingProvider(options.csvRows));
  }
  const configured =
    options.streamingProvider !== undefined ? options.streamingProvider : resolveStreamingProvider(env);
  if (configured) streamingProviders.push(configured);

  const [artist, rawTracks] = await Promise.all([
    catalogProvider.getArtist(options.artistId),
    catalogProvider.getTracks(options.artistId, { limit: options.maxTracks }),
  ]);

  const sources: DataSourceRecord[] = [];
  const catalogDescriptor = catalogProvider.describe();
  sources.push({
    id: catalogDescriptor.id,
    label: catalogDescriptor.label,
    kind: "catalog",
    provenance: catalogDescriptor.provenance,
    fetchedAt: artist.fetchedAt,
    supplies: catalogDescriptor.supplies,
    missing: catalogDescriptor.missing,
    isMock: catalogDescriptor.isMock,
  });

  let tracks: CatalogTrack[] = rawTracks;

  for (const streamingProvider of streamingProviders) {
    if (!streamingProvider.isConfigured()) continue;
    const descriptor = streamingProvider.describe();
    const data = await streamingProvider.getStreamData(options.artistId, tracks);
    const observedAt = now.toISOString();
    let covered = 0;

    tracks = tracks.map((track) => {
      // A higher-priority provider already answered for this track.
      if (track.dailyStreams.value !== null) return track;
      const entry = data.get(track.spotifyId);
      if (!entry || entry.dailyStreams === null) return track;
      covered++;
      return {
        ...track,
        dailyStreams: metric(
          entry.dailyStreams,
          descriptor.provenance,
          descriptor.label,
          observedAt,
          descriptor.reliability,
          entry.history.length > 0
            ? `Seven-day average of an observed daily series (${entry.history.length} days).`
            : "Observed figure supplied by the streaming data source.",
        ),
        totalStreams:
          entry.totalStreams === null
            ? track.totalStreams
            : metric(entry.totalStreams, descriptor.provenance, descriptor.label, observedAt, descriptor.reliability),
        history:
          entry.history.length > 0
            ? {
                points: entry.history,
                source: descriptor.label,
                provenance: descriptor.provenance,
                reliability: descriptor.reliability,
              }
            : null,
      };
    });

    // Only record a source that actually contributed something, so the data
    // panel does not list a provider that turned out to have no coverage.
    if (covered > 0) {
      sources.push({
        id: descriptor.id,
        label: `${descriptor.label} — ${covered} track${covered === 1 ? "" : "s"}`,
        kind: "streaming-history",
        provenance: descriptor.provenance,
        fetchedAt: observedAt,
        supplies: descriptor.supplies,
        missing: descriptor.missing,
        isMock: descriptor.isMock,
      });
    }
  }

  // Fill the gaps with the popularity model — clearly badged ESTIMATED.
  const stillMissing = tracks.filter((t) => t.dailyStreams.value === null).length;
  if (stillMissing > 0) {
    const { tracks: estimated, estimatedCount } = applyPopularityEstimates(
      tracks,
      options.popularityModel ?? DEFAULT_POPULARITY_MODEL,
      now,
    );
    tracks = estimated;
    if (estimatedCount > 0) {
      const descriptor = describePopularityEstimator();
      sources.push({
        id: descriptor.id,
        label: descriptor.label,
        kind: "streaming-history",
        provenance: "ESTIMATED",
        fetchedAt: now.toISOString(),
        supplies: descriptor.supplies,
        missing: descriptor.missing,
        isMock: false,
      });
    }
  }

  return {
    artist,
    tracks,
    sources,
    containsMockData: sources.some((s) => s.isMock),
    fetchedAt: now.toISOString(),
  };
}

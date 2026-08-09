/**
 * SYNTHETIC DEVELOPMENT DATA — NOT REAL.
 *
 * Everything this file produces is invented so the application can be run,
 * demoed and tested with no API credentials. It is deterministic (seeded by the
 * artist ID) so tests are reproducible.
 *
 * Every artifact it emits is marked `isMock: true`, which propagates through
 * `CatalogSnapshot.containsMockData` into:
 *   • a persistent banner on the dashboard
 *   • a hard confidence ceiling of 30%
 *   • a "synthetic data" warning in the exported report
 *
 * Nothing here should ever be presented as a real valuation.
 */

import { metric, unavailable, type ArtistProfile, type CatalogTrack, type DailyStreamPoint } from "@/lib/valuation/types";
import type {
  CatalogDataProvider,
  ProviderDescriptor,
  StreamingHistoryProvider,
  TrackStreamData,
} from "../types";

const MOCK_SOURCE = "Mock provider (synthetic development data)";

/** Deterministic xorshift PRNG so a given artist ID always yields the same catalogue. */
function makeRng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
}

const TITLE_A = ["Midnight", "Paper", "Golden", "Neon", "Silent", "Velvet", "Static", "Amber", "Hollow", "Crimson", "Lantern", "Orbit", "Marble", "Copper", "Winter", "Echo", "Slow", "Wildfire", "Salt", "Glass"];
const TITLE_B = ["Avenue", "Hearts", "Rain", "Lines", "Ghost", "Motion", "Weather", "Fever", "Signal", "Anthem", "Letters", "Season", "Machine", "Tide", "Chapter", "Mirage", "Runner", "Hymn", "Static", "Cathedral"];

export const MOCK_ARTIST_PRESETS: Record<string, { name: string; profile: "growing" | "stable" | "declining" | "onehit" | "sparse" }> = {
  // Any 22-char ID works; these named presets let the demo show different shapes.
  "1MockGrowing0000000000": { name: "Nova Ashford (mock)", profile: "growing" },
  "2MockStable00000000000": { name: "The Paper Lanterns (mock)", profile: "stable" },
  "3MockDeclining00000000": { name: "Ridgeway (mock)", profile: "declining" },
  "4MockOneHit00000000000": { name: "Cass Verity (mock)", profile: "onehit" },
  "5MockSparse00000000000": { name: "Unlit Room (mock)", profile: "sparse" },
};

type Profile = "growing" | "stable" | "declining" | "onehit" | "sparse";

function profileFor(artistId: string, rng: () => number): Profile {
  const preset = MOCK_ARTIST_PRESETS[artistId];
  if (preset) return preset.profile;
  const profiles: Profile[] = ["growing", "stable", "declining", "onehit"];
  return profiles[Math.floor(rng() * profiles.length)];
}

export class MockCatalogProvider implements CatalogDataProvider {
  describe(): ProviderDescriptor {
    return {
      id: "mock-catalog",
      label: "Mock catalogue provider (synthetic data)",
      kind: "catalog",
      provenance: "ESTIMATED",
      reliability: 0.1,
      supplies: ["artist.*", "track.* (all synthetic)"],
      missing: ["anything real"],
      isMock: true,
    };
  }

  isConfigured(): boolean {
    return true;
  }

  async getArtist(artistId: string): Promise<ArtistProfile> {
    const rng = makeRng(artistId);
    const preset = MOCK_ARTIST_PRESETS[artistId];
    const name = preset?.name ?? `${TITLE_A[Math.floor(rng() * TITLE_A.length)]} ${TITLE_B[Math.floor(rng() * TITLE_B.length)]} (mock)`;
    const fetchedAt = new Date().toISOString();
    const followers = Math.round(5_000 + rng() * 900_000);

    return {
      spotifyId: artistId,
      name,
      followers: metric(followers, "ESTIMATED", MOCK_SOURCE, fetchedAt, 0.1, "Synthetic development data."),
      popularity: metric(Math.round(28 + rng() * 55), "ESTIMATED", MOCK_SOURCE, fetchedAt, 0.1, "Synthetic development data."),
      monthlyListeners: metric(
        Math.round(followers * (2 + rng() * 6)),
        "ESTIMATED",
        MOCK_SOURCE,
        fetchedAt,
        0.1,
        "Synthetic development data. The real Spotify Web API does not expose monthly listeners.",
      ),
      genres: ["indie pop", "alternative"],
      imageUrl: null,
      externalUrl: `https://open.spotify.com/artist/${artistId}`,
      fetchedAt,
    };
  }

  async getTracks(artistId: string, options?: { limit?: number }): Promise<CatalogTrack[]> {
    const rng = makeRng(`${artistId}:tracks`);
    const profile = profileFor(artistId, makeRng(artistId));
    const fetchedAt = new Date().toISOString();

    const count =
      profile === "sparse" ? 3 : profile === "onehit" ? 14 : 12 + Math.floor(rng() * 20);
    const limit = Math.min(options?.limit ?? 200, count);

    const tracks: CatalogTrack[] = [];
    const now = Date.now();

    for (let i = 0; i < limit; i++) {
      const ageYears =
        profile === "declining" ? 4 + rng() * 9 : profile === "growing" ? rng() * 3.5 : rng() * 7;
      const releaseMs = now - ageYears * 365.25 * 24 * 3600 * 1000;
      const releaseDate = new Date(releaseMs).toISOString().slice(0, 10);

      // Popularity distribution: one clear lead track, then a long tail.
      let popularity: number;
      if (profile === "onehit") popularity = i === 0 ? 74 : Math.max(1, Math.round(12 + rng() * 14));
      else if (profile === "sparse") popularity = Math.round(4 + rng() * 14);
      else popularity = Math.max(1, Math.round(66 * Math.exp(-i / 6) + rng() * 12 - 4));

      // The two word lists give 20 distinct pairings before repeating, so past
      // that point a roman-numeral suffix keeps every title unique — duplicate
      // titles would make CSV title-matching ambiguous in the demo data.
      const titleBase = `${TITLE_A[(i * 7 + 3) % TITLE_A.length]} ${TITLE_B[(i * 11 + 5) % TITLE_B.length]}`;
      const cycle = Math.floor(i / TITLE_A.length);
      const name = cycle === 0 ? titleBase : `${titleBase} ${"II III IV V VI".split(" ")[cycle - 1] ?? cycle + 1}`;

      tracks.push({
        spotifyId: `mock${String(i).padStart(2, "0")}${artistId.slice(0, 16)}`.slice(0, 22),
        name,
        albumId: `mockalbum${i % 5}`,
        albumName: `Mock Album ${(i % 5) + 1}`,
        albumType: i % 4 === 0 ? "single" : "album",
        releaseDate,
        releaseDatePrecision: "day",
        durationMs: Math.round(150_000 + rng() * 120_000),
        popularity: metric(popularity, "ESTIMATED", MOCK_SOURCE, fetchedAt, 0.1, "Synthetic development data."),
        isrc: `MOCK${String(i).padStart(8, "0")}`,
        explicit: false,
        availableMarketCount: metric(Math.round(150 + rng() * 30), "ESTIMATED", MOCK_SOURCE, fetchedAt, 0.1),
        dailyStreams: unavailable("Populated by the mock streaming provider."),
        totalStreams: unavailable("Populated by the mock streaming provider."),
        history: null,
      });
    }

    return tracks.sort((a, b) => (b.popularity.value ?? 0) - (a.popularity.value ?? 0));
  }
}

export class MockStreamingProvider implements StreamingHistoryProvider {
  constructor(private readonly historyDays = 120) {}

  describe(): ProviderDescriptor {
    return {
      id: "mock-streaming",
      label: "Mock streaming history (synthetic data)",
      kind: "streaming-history",
      provenance: "ACTUAL",
      reliability: 0.1,
      supplies: ["track.dailyStreams", "track.history"],
      missing: ["anything real"],
      isMock: true,
    };
  }

  isConfigured(): boolean {
    return true;
  }

  async getStreamData(artistId: string, tracks: CatalogTrack[]): Promise<Map<string, TrackStreamData>> {
    const profile = profileFor(artistId, makeRng(artistId));
    const out = new Map<string, TrackStreamData>();
    const today = new Date();

    tracks.forEach((track, index) => {
      const rng = makeRng(`${artistId}:${track.spotifyId}`);
      const popularity = track.popularity.value ?? 20;
      const baseDaily = Math.max(1, 3.5 * Math.exp(0.1378 * popularity));

      // Trend per profile.
      let dailyDrift: number;
      switch (profile) {
        case "growing":
          dailyDrift = 0.0022 + rng() * 0.0018;
          break;
        case "declining":
          dailyDrift = -0.0025 - rng() * 0.0015;
          break;
        case "onehit":
          dailyDrift = index === 0 ? -0.006 : -0.0004;
          break;
        case "sparse":
          dailyDrift = -0.0002;
          break;
        default:
          dailyDrift = -0.0004 + rng() * 0.0008;
      }

      const noise = profile === "onehit" && index === 0 ? 0.35 : 0.12;
      const points: DailyStreamPoint[] = [];
      const days = profile === "sparse" ? 20 : this.historyDays;

      for (let d = days - 1; d >= 0; d--) {
        const date = new Date(today.getTime() - d * 86_400_000).toISOString().slice(0, 10);
        const trend = Math.exp(dailyDrift * (days - d));
        const weekly = 1 + 0.08 * Math.sin(((days - d) / 7) * Math.PI * 2);
        const jitter = 1 + (rng() - 0.5) * 2 * noise;
        points.push({ date, streams: Math.max(0, Math.round(baseDaily * trend * weekly * jitter)) });
      }

      const recent = points.slice(-7);
      out.set(track.spotifyId, {
        trackId: track.spotifyId,
        dailyStreams: recent.reduce((a, p) => a + p.streams, 0) / recent.length,
        totalStreams: null,
        history: points,
      });
    });

    return out;
  }
}

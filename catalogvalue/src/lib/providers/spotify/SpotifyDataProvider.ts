/**
 * Official Spotify Web API catalogue provider (Client Credentials flow).
 *
 * WHAT THIS PROVIDER CAN AND CANNOT DO — read this before extending it.
 *
 * The Spotify Web API provides:
 *   • artist name, followers, genres, images
 *   • a 0-100 `popularity` index for the artist and for each track
 *   • album/track metadata: release dates, ISRCs, durations, available markets
 *
 * The Spotify Web API does NOT provide:
 *   • stream counts (lifetime, daily or otherwise)
 *   • monthly listeners
 *   • save rates, playlist adds, skip rates
 *   • territory-level breakdowns
 *
 * Those figures live in Spotify for Artists, which is gated to the rights
 * holder. This provider therefore does not attempt to obtain them. It uses only
 * documented public endpoints with an app token, honours 429 Retry-After, and
 * never scrapes the web player or any private endpoint. Where a metric is
 * unavailable it returns `unavailable(...)` and the UI says so.
 */

import { metric, unavailable, type ArtistProfile, type CatalogTrack } from "@/lib/valuation/types";
import { ProviderError, type CatalogDataProvider, type ProviderDescriptor } from "../types";

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const API_BASE = "https://api.spotify.com/v1";
const SOURCE_LABEL = "Spotify Web API";

interface TokenState {
  accessToken: string;
  expiresAt: number;
}

export interface SpotifyProviderOptions {
  clientId: string;
  clientSecret: string;
  market?: string;
  /** Hard cap on tracks fetched, to bound API usage and response size. */
  maxTracks?: number;
  fetchImpl?: typeof fetch;
}

export class SpotifyDataProvider implements CatalogDataProvider {
  private token: TokenState | null = null;
  private readonly market: string;
  private readonly maxTracks: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: SpotifyProviderOptions) {
    this.market = options.market ?? "US";
    this.maxTracks = options.maxTracks ?? 200;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  describe(): ProviderDescriptor {
    return {
      id: "spotify-web-api",
      label: "Spotify Web API (official)",
      kind: "catalog",
      provenance: "ACTUAL",
      reliability: 1,
      supplies: [
        "artist.name",
        "artist.followers",
        "artist.popularity",
        "artist.genres",
        "track.name",
        "track.releaseDate",
        "track.popularity",
        "track.isrc",
        "track.durationMs",
        "track.availableMarkets",
      ],
      missing: [
        "artist.monthlyListeners",
        "track.streams",
        "track.dailyStreams",
        "track.saveRate",
        "track.playlistAdds",
        "track.territorySplit",
      ],
      isMock: false,
      docsUrl: "https://developer.spotify.com/documentation/web-api",
    };
  }

  isConfigured(): boolean {
    return Boolean(this.options.clientId && this.options.clientSecret);
  }

  // -------------------------------------------------------------------------

  private async getToken(): Promise<string> {
    if (!this.isConfigured()) {
      throw new ProviderError(
        "Spotify API credentials are not configured. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.",
        "NOT_CONFIGURED",
        503,
      );
    }
    const now = Date.now();
    if (this.token && this.token.expiresAt > now + 30_000) return this.token.accessToken;

    const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString("base64");
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      cache: "no-store",
    });

    if (!res.ok) {
      throw new ProviderError(
        `Spotify authentication failed (${res.status}). Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.`,
        "AUTH_ERROR",
        502,
      );
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { accessToken: json.access_token, expiresAt: now + json.expires_in * 1000 };
    return this.token.accessToken;
  }

  private async apiGet<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(`${API_BASE}${path}`);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }

    // One retry on 429, respecting Retry-After as the API documents.
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getToken();
      const res = await this.fetchImpl(url.toString(), {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });

      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after") ?? "1");
        if (attempt === 0 && retryAfter <= 5) {
          await sleep(retryAfter * 1000);
          continue;
        }
        throw new ProviderError(
          "Spotify rate limit reached. Please try again shortly.",
          "RATE_LIMITED",
          429,
          retryAfter,
        );
      }
      if (res.status === 404) {
        throw new ProviderError("That Spotify artist could not be found.", "NOT_FOUND", 404);
      }
      if (res.status === 401) {
        // Token may have been revoked mid-flight; drop it and retry once.
        this.token = null;
        if (attempt === 0) continue;
        throw new ProviderError("Spotify rejected the API token.", "AUTH_ERROR", 502);
      }
      if (!res.ok) {
        throw new ProviderError(`Spotify API error (${res.status}).`, "UPSTREAM_ERROR", 502);
      }
      return (await res.json()) as T;
    }
    throw new ProviderError("Spotify API error.", "UPSTREAM_ERROR", 502);
  }

  // -------------------------------------------------------------------------

  async getArtist(artistId: string): Promise<ArtistProfile> {
    const raw = await this.apiGet<SpotifyArtist>(`/artists/${artistId}`);
    const fetchedAt = new Date().toISOString();

    return {
      spotifyId: raw.id,
      name: raw.name,
      followers: metric(raw.followers?.total ?? null, "ACTUAL", SOURCE_LABEL, fetchedAt, 1),
      popularity: metric(raw.popularity ?? null, "ACTUAL", SOURCE_LABEL, fetchedAt, 1),
      monthlyListeners: unavailable(
        "The Spotify Web API does not expose monthly listeners. Connect a licensed analytics provider or upload a Spotify for Artists export.",
      ),
      genres: raw.genres ?? [],
      imageUrl: raw.images?.[0]?.url ?? null,
      externalUrl: raw.external_urls?.spotify ?? `https://open.spotify.com/artist/${raw.id}`,
      fetchedAt,
    };
  }

  async getTracks(artistId: string, options?: { limit?: number }): Promise<CatalogTrack[]> {
    const limit = Math.min(options?.limit ?? this.maxTracks, this.maxTracks);
    const fetchedAt = new Date().toISOString();

    // 1. Albums the artist is a primary credit on. `appears_on` is excluded
    //    deliberately: a feature on someone else's record is not this artist's
    //    catalogue asset, and including it would inflate the valuation.
    const albums = await this.getAllAlbums(artistId);

    // 2. Full album objects carry the track list.
    const albumIds = albums.map((a) => a.id).slice(0, 100);
    const fullAlbums: SpotifyAlbum[] = [];
    for (const batch of chunk(albumIds, 20)) {
      const res = await this.apiGet<{ albums: (SpotifyAlbum | null)[] }>("/albums", {
        ids: batch.join(","),
        market: this.market,
      });
      for (const album of res.albums) if (album) fullAlbums.push(album);
    }

    // 3. Collect candidate tracks credited to this artist.
    interface Candidate {
      id: string;
      name: string;
      album: SpotifyAlbum;
      durationMs: number | null;
    }
    const candidates: Candidate[] = [];
    for (const album of fullAlbums) {
      for (const t of album.tracks?.items ?? []) {
        if (!t?.id) continue;
        const credited = (t.artists ?? []).some((a) => a.id === artistId);
        if (!credited) continue;
        candidates.push({ id: t.id, name: t.name, album, durationMs: t.duration_ms ?? null });
      }
    }

    if (candidates.length === 0) return [];

    // 4. Full track objects for popularity + ISRC.
    const byId = new Map<string, SpotifyTrack>();
    const uniqueIds = [...new Set(candidates.map((c) => c.id))].slice(0, limit * 3);
    for (const batch of chunk(uniqueIds, 50)) {
      const res = await this.apiGet<{ tracks: (SpotifyTrack | null)[] }>("/tracks", {
        ids: batch.join(","),
        market: this.market,
      });
      for (const t of res.tracks) if (t) byId.set(t.id, t);
    }

    // 5. De-duplicate. The same recording routinely appears on a single, an
    //    album and a deluxe edition; counting it three times would triple that
    //    song's contribution to the valuation. ISRC is the reliable key; where
    //    it is missing we fall back to a normalised title.
    const deduped = new Map<string, CatalogTrack>();
    for (const candidate of candidates) {
      const full = byId.get(candidate.id);
      if (!full) continue;
      const isrc = full.external_ids?.isrc ?? null;
      const key = isrc ?? `name:${normaliseTitle(candidate.name)}`;

      const album = candidate.album;
      const track: CatalogTrack = {
        spotifyId: full.id,
        name: full.name,
        albumId: album.id,
        albumName: album.name,
        albumType: normaliseAlbumType(album.album_type),
        releaseDate: album.release_date ?? null,
        releaseDatePrecision: (album.release_date_precision as CatalogTrack["releaseDatePrecision"]) ?? "unknown",
        durationMs: full.duration_ms ?? candidate.durationMs,
        popularity: metric(full.popularity ?? null, "ACTUAL", SOURCE_LABEL, fetchedAt, 1),
        isrc,
        explicit: Boolean(full.explicit),
        availableMarketCount: metric(
          full.available_markets?.length ?? null,
          "ACTUAL",
          SOURCE_LABEL,
          fetchedAt,
          1,
        ),
        dailyStreams: unavailable("The Spotify Web API does not publish stream counts."),
        totalStreams: unavailable("The Spotify Web API does not publish stream counts."),
        history: null,
      };

      const existing = deduped.get(key);
      if (!existing) {
        deduped.set(key, track);
        continue;
      }
      // Keep the earliest release (the original) but the highest popularity,
      // which is the version listeners actually play.
      const keepDate =
        existing.releaseDate && track.releaseDate
          ? existing.releaseDate <= track.releaseDate
            ? existing.releaseDate
            : track.releaseDate
          : existing.releaseDate ?? track.releaseDate;
      const better = (track.popularity.value ?? -1) > (existing.popularity.value ?? -1) ? track : existing;
      deduped.set(key, { ...better, releaseDate: keepDate });
    }

    return [...deduped.values()]
      .sort((a, b) => (b.popularity.value ?? 0) - (a.popularity.value ?? 0))
      .slice(0, limit);
  }

  private async getAllAlbums(artistId: string): Promise<SpotifyAlbum[]> {
    const out: SpotifyAlbum[] = [];
    let offset = 0;
    // Bounded loop: 100 albums (2 pages × 50) is plenty for a valuation and
    // keeps API usage predictable.
    for (let page = 0; page < 2; page++) {
      const res = await this.apiGet<{ items: SpotifyAlbum[]; next: string | null }>(
        `/artists/${artistId}/albums`,
        {
          include_groups: "album,single,compilation",
          limit: 50,
          offset,
          market: this.market,
        },
      );
      out.push(...(res.items ?? []));
      if (!res.next) break;
      offset += 50;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------

function normaliseTitle(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s*[-(\[]\s*(remaster(ed)?|deluxe|radio edit|single version|album version|bonus track|explicit|clean)[^)\]]*[)\]]?/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function normaliseAlbumType(t: string | undefined): CatalogTrack["albumType"] {
  if (t === "album" || t === "single" || t === "compilation") return t;
  return "unknown";
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// --- Minimal shapes of the Spotify API responses we consume -----------------

interface SpotifyArtist {
  id: string;
  name: string;
  popularity?: number;
  followers?: { total: number };
  genres?: string[];
  images?: { url: string }[];
  external_urls?: { spotify: string };
}

interface SpotifyAlbum {
  id: string;
  name: string;
  album_type?: string;
  release_date?: string;
  release_date_precision?: string;
  tracks?: { items: SpotifySimplifiedTrack[] };
}

interface SpotifySimplifiedTrack {
  id: string;
  name: string;
  duration_ms?: number;
  artists?: { id: string; name: string }[];
}

interface SpotifyTrack {
  id: string;
  name: string;
  popularity?: number;
  duration_ms?: number;
  explicit?: boolean;
  available_markets?: string[];
  external_ids?: { isrc?: string };
}

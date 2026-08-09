/**
 * Parsing of Spotify artist references.
 *
 * Accepts the forms a user is realistically going to paste:
 *   https://open.spotify.com/artist/0TnOYISbd1XYRBk9myaseg
 *   https://open.spotify.com/intl-de/artist/0TnOYISbd1XYRBk9myaseg?si=abc
 *   spotify:artist:0TnOYISbd1XYRBk9myaseg
 *   0TnOYISbd1XYRBk9myaseg  (bare id)
 */

/** Spotify IDs are base62, 22 characters. */
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

export interface ParsedArtistRef {
  ok: boolean;
  artistId: string | null;
  error: string | null;
}

export function parseSpotifyArtistUrl(input: string): ParsedArtistRef {
  const raw = (input ?? "").trim();
  if (!raw) return { ok: false, artistId: null, error: "Enter a Spotify artist profile URL." };

  if (SPOTIFY_ID.test(raw)) return { ok: true, artistId: raw, error: null };

  const uriMatch = /^spotify:artist:([A-Za-z0-9]{22})$/.exec(raw);
  if (uriMatch) return { ok: true, artistId: uriMatch[1], error: null };

  let url: URL;
  try {
    url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
  } catch {
    return { ok: false, artistId: null, error: "That does not look like a Spotify URL." };
  }

  const host = url.hostname.toLowerCase();
  if (host !== "open.spotify.com" && host !== "play.spotify.com" && host !== "spotify.com" && host !== "www.spotify.com") {
    return { ok: false, artistId: null, error: "Only open.spotify.com artist links are supported." };
  }

  // Path may be /artist/ID or /intl-xx/artist/ID
  const segments = url.pathname.split("/").filter(Boolean);
  const artistIndex = segments.findIndex((s) => s === "artist");
  if (artistIndex === -1 || artistIndex + 1 >= segments.length) {
    const kind = segments.find((s) => ["track", "album", "playlist", "user", "show", "episode"].includes(s));
    if (kind) {
      return {
        ok: false,
        artistId: null,
        error: `That is a Spotify ${kind} link. Paste the artist profile link instead.`,
      };
    }
    return { ok: false, artistId: null, error: "No artist ID found in that URL." };
  }

  const id = segments[artistIndex + 1];
  if (!SPOTIFY_ID.test(id)) {
    return { ok: false, artistId: null, error: "The artist ID in that URL is not valid." };
  }
  return { ok: true, artistId: id, error: null };
}

export function artistUrlFromId(id: string): string {
  return `https://open.spotify.com/artist/${id}`;
}

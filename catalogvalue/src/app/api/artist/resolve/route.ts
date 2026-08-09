import { NextResponse } from "next/server";
import { assertSameOrigin, clientIp, enforceRateLimit, errorResponse, HttpError } from "@/lib/auth/guard";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import { resolveCatalogProvider } from "@/lib/providers/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Lightweight preview: confirms the artist exists and returns the profile only,
 * so the UI can show who it is about to value before running the full pipeline.
 */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await enforceRateLimit(`resolve:${clientIp(request)}`, 120);

    const body = (await request.json().catch(() => null)) as { artistUrl?: string } | null;
    const parsed = parseSpotifyArtistUrl(body?.artistUrl ?? "");
    if (!parsed.ok || !parsed.artistId) {
      throw new HttpError(parsed.error ?? "Invalid Spotify artist URL.", 400, "invalid_artist_url");
    }

    const provider = resolveCatalogProvider();
    const artist = await provider.getArtist(parsed.artistId);
    const descriptor = provider.describe();

    return NextResponse.json({
      artist,
      provider: { id: descriptor.id, label: descriptor.label, isMock: descriptor.isMock },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

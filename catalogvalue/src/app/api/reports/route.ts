import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepository } from "@/lib/db";
import { assertSameOrigin, errorResponse, HttpError, requireUser } from "@/lib/auth/guard";
import type { ValuationResult } from "@/lib/valuation/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** List the signed-in user's saved reports. */
export async function GET(request: Request) {
  try {
    const session = await requireUser();
    const repo = await getRepository();
    const url = new URL(request.url);
    const artistId = url.searchParams.get("artistId");

    const reports = artistId
      ? await repo.listValuationsForArtist(session.userId, artistId, 200)
      : await repo.listValuations(session.userId, 100);

    return NextResponse.json({ reports });
  } catch (err) {
    return errorResponse(err);
  }
}

const saveSchema = z.object({
  result: z.record(z.unknown()),
});

/**
 * Persist a valuation. The client posts back the exact document it is looking
 * at, so the saved record and the on-screen report are guaranteed identical.
 * The payload is size-capped and the denormalised columns are derived
 * server-side from the document rather than trusted from the client.
 */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireUser();

    const raw = await request.text();
    if (raw.length > 8_000_000) throw new HttpError("Report payload is too large.", 413, "payload_too_large");

    const body = saveSchema.safeParse(JSON.parse(raw));
    if (!body.success) throw new HttpError("Invalid report payload.", 400, "invalid_request");

    const result = body.data.result as unknown as ValuationResult;
    if (!result?.artist?.spotifyId || !result?.headline) {
      throw new HttpError("Invalid report payload.", 400, "invalid_request");
    }

    const repo = await getRepository();
    const record = await repo.saveValuation(session.userId, result);
    await repo.recordEvent("valuation.saved", session.userId, result.artist.spotifyId);

    return NextResponse.json({ id: record.id, createdAt: record.createdAt });
  } catch (err) {
    return errorResponse(err);
  }
}

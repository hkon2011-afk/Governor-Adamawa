import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepository } from "@/lib/db";
import { assertSameOrigin, errorResponse, HttpError, requireUser } from "@/lib/auth/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  valuationId: z.string().min(1).max(100),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

/** Mint a read-only share link for a report the caller owns. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireUser();
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Invalid request.", 400, "invalid_request");

    const repo = await getRepository();
    const record = await repo.getValuation(body.data.valuationId);
    if (!record || record.userId !== session.userId) {
      throw new HttpError("Report not found.", 404, "not_found");
    }

    const days = body.data.expiresInDays ?? 30;
    const expiresAt = days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString();
    const share = await repo.createShare(record.id, session.userId, expiresAt);

    const base = process.env.NEXT_PUBLIC_APP_URL ?? new URL(request.url).origin;
    return NextResponse.json({
      token: share.token,
      url: `${base.replace(/\/$/, "")}/share/${share.token}`,
      expiresAt: share.expiresAt,
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Revoke a share link. */
export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireUser();
    const token = new URL(request.url).searchParams.get("token");
    if (!token) throw new HttpError("Missing token.", 400, "invalid_request");

    const repo = await getRepository();
    const revoked = await repo.revokeShare(token, session.userId);
    if (!revoked) throw new HttpError("Share link not found.", 404, "not_found");
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}

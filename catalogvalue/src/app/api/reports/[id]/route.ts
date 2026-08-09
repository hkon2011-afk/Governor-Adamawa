import { NextResponse } from "next/server";
import { getRepository } from "@/lib/db";
import { assertSameOrigin, errorResponse, HttpError, requireUser } from "@/lib/auth/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireUser();
    const { id } = await ctx.params;
    const repo = await getRepository();
    const record = await repo.getValuation(id);

    // Ownership check before returning anything — a valid report id belonging
    // to someone else must read as "not found", not as "forbidden".
    if (!record || record.userId !== session.userId) {
      throw new HttpError("Report not found.", 404, "not_found");
    }
    return NextResponse.json({ report: record });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertSameOrigin(request);
    const session = await requireUser();
    const { id } = await ctx.params;
    const repo = await getRepository();
    const deleted = await repo.deleteValuation(id, session.userId);
    if (!deleted) throw new HttpError("Report not found.", 404, "not_found");
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}

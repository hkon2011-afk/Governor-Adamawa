import { NextResponse } from "next/server";
import { assertSameOrigin, errorResponse, HttpError, requireAdmin } from "@/lib/auth/guard";
import { getRepository } from "@/lib/db";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireAdmin();
    const repo = await getRepository();
    const [stats, users] = await Promise.all([repo.getUsageStats(), repo.listUsers(100)]);

    return NextResponse.json({
      stats,
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        createdAt: u.createdAt,
        lastLoginAt: u.lastLoginAt,
      })),
    });
  } catch (err) {
    return errorResponse(err);
  }
}

const roleSchema = z.object({
  userId: z.string().min(1).max(100),
  role: z.enum(["user", "admin"]),
});

export async function PATCH(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireAdmin();
    const body = roleSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Invalid request.", 400, "invalid_request");

    // Guard against an admin removing their own access and locking the
    // instance out of its own admin panel.
    if (body.data.userId === session.userId && body.data.role !== "admin") {
      throw new HttpError("You cannot remove your own administrator access.", 400, "self_demote");
    }

    const repo = await getRepository();
    await repo.setUserRole(body.data.userId, body.data.role);
    await repo.recordEvent("admin.user.role_changed", session.userId, null, body.data);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}

import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepository } from "@/lib/db";
import { normaliseEmail, verifyPassword } from "@/lib/auth/password";
import { setSessionCookie } from "@/lib/auth/session";
import { assertSameOrigin, clientIp, enforceRateLimit, errorResponse, HttpError } from "@/lib/auth/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(200),
});

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Enter your email address and password.", 400, "invalid_request");

    const email = normaliseEmail(body.data.email);
    // Limit per IP and per account, so neither a spray nor a targeted attack
    // gets unlimited attempts.
    await enforceRateLimit(`login-ip:${clientIp(request)}`, 30);
    await enforceRateLimit(`login-email:${email}`, 10);

    const repo = await getRepository();
    const user = await repo.findUserByEmail(email);

    // Always run a comparison so a missing account and a wrong password take
    // roughly the same time.
    const placeholder = "$2b$12$0000000000000000000000000000000000000000000000000000";
    const ok = await verifyPassword(body.data.password, user?.passwordHash ?? placeholder);

    if (!user || !ok) {
      throw new HttpError("Incorrect email address or password.", 401, "bad_credentials");
    }

    await repo.markLogin(user.id);
    await setSessionCookie({ userId: user.id, email: user.email, role: user.role });
    return NextResponse.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (err) {
    return errorResponse(err);
  }
}

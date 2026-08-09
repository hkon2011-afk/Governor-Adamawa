import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepository } from "@/lib/db";
import { checkPasswordStrength, hashPassword, isValidEmail, normaliseEmail } from "@/lib/auth/password";
import { setSessionCookie } from "@/lib/auth/session";
import { assertSameOrigin, clientIp, enforceRateLimit, errorResponse, HttpError } from "@/lib/auth/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(200),
  name: z.string().max(120).optional(),
});

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await enforceRateLimit(`register:${clientIp(request)}`, 10);

    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Enter an email address and password.", 400, "invalid_request");

    const email = normaliseEmail(body.data.email);
    if (!isValidEmail(email)) throw new HttpError("That email address does not look valid.", 400, "invalid_email");

    const strength = checkPasswordStrength(body.data.password);
    if (!strength.ok) throw new HttpError(strength.message ?? "Choose a stronger password.", 400, "weak_password");

    const repo = await getRepository();
    const existing = await repo.findUserByEmail(email);
    if (existing) {
      // Deliberately the same shape of message as a successful path would not
      // leak, but registration inherently reveals existence — so be plain
      // rather than pretending otherwise.
      throw new HttpError("An account with that email already exists. Sign in instead.", 409, "email_taken");
    }

    const adminEmails = (process.env.ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    // The very first account is an admin so a fresh deployment is usable.
    const isFirstUser = (await repo.countUsers()) === 0;
    const role = adminEmails.includes(email) || isFirstUser ? "admin" : "user";

    const user = await repo.createUser({
      email,
      name: body.data.name?.trim() || null,
      passwordHash: await hashPassword(body.data.password),
      role,
    });

    await setSessionCookie({ userId: user.id, email: user.email, role: user.role });
    return NextResponse.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (err) {
    return errorResponse(err);
  }
}

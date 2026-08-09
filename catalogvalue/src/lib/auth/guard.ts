/**
 * Route guards and request-level protections used by the API layer.
 */

import { NextResponse } from "next/server";
import { getSession, type SessionPayload } from "./session";
import { getRepository } from "@/lib/db";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code = "error",
  ) {
    super(message);
  }
}

export function errorResponse(err: unknown): NextResponse {
  if (err instanceof HttpError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  const anyErr = err as { name?: string; message?: string; status?: number; code?: string };
  if (anyErr?.name === "ProviderError") {
    return NextResponse.json(
      { error: anyErr.message, code: anyErr.code },
      { status: anyErr.status ?? 502 },
    );
  }
  console.error("[CatalogValue] Unhandled error:", err);
  return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
}

export async function requireUser(): Promise<SessionPayload> {
  const session = await getSession();
  if (!session) throw new HttpError("You need to sign in to do that.", 401, "unauthenticated");
  return session;
}

export async function requireAdmin(): Promise<SessionPayload> {
  const session = await requireUser();
  if (session.role !== "admin") throw new HttpError("Administrator access required.", 403, "forbidden");
  // Re-check against the database rather than trusting the role baked into the
  // token: a role revoked five minutes ago must not still work for seven days.
  const repo = await getRepository();
  const user = await repo.findUserById(session.userId);
  if (!user || user.role !== "admin") {
    throw new HttpError("Administrator access required.", 403, "forbidden");
  }
  return session;
}

/**
 * Same-origin check for state-changing requests. SameSite=Lax already blocks
 * cross-site form POSTs; this closes the gap for fetch-based CSRF attempts that
 * set no Origin-safe content type.
 */
export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (!origin) return; // same-origin fetches from the app always send Origin for POST
  let allowed: string[] = [];
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) allowed.push(new URL(configured).origin);
  allowed.push(new URL(request.url).origin);
  allowed = allowed.filter(Boolean);
  if (!allowed.includes(origin)) {
    throw new HttpError("Cross-origin request rejected.", 403, "bad_origin");
  }
}

/** Best-effort client IP for rate limiting. */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return request.headers.get("x-real-ip") ?? "unknown";
}

export async function enforceRateLimit(bucket: string, limitPerHour: number): Promise<void> {
  if (limitPerHour <= 0) return;
  const repo = await getRepository();
  const { allowed, resetAt } = await repo.hitRateLimit(bucket, 3600, limitPerHour);
  if (!allowed) {
    throw new HttpError(
      `Rate limit reached. Try again after ${new Date(resetAt).toLocaleTimeString()}.`,
      429,
      "rate_limited",
    );
  }
}

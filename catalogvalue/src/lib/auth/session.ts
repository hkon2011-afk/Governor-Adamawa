/**
 * Session handling.
 *
 * Signed, HTTP-only, SameSite=Lax cookie carrying a short JWT (jose, HS256).
 * No session state in the database, so it works unchanged on serverless.
 *
 * Security properties:
 *   • httpOnly + secure (in production) + sameSite=lax → not readable by JS,
 *     not sent on cross-site POSTs
 *   • 7-day expiry, verified server-side on every request
 *   • AUTH_SECRET is required in production; the app refuses to issue sessions
 *     with a development fallback secret when NODE_ENV === "production"
 *   • state-changing API routes additionally require an Origin check
 */

import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";

export const SESSION_COOKIE = "cv_session";
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export interface SessionPayload {
  userId: string;
  email: string;
  role: "user" | "admin";
}

let cachedKey: Uint8Array | null = null;

function secretKey(): Uint8Array {
  if (cachedKey) return cachedKey;
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "AUTH_SECRET must be set to a random string of at least 32 characters in production.",
      );
    }
    // Development-only deterministic fallback so `npm run dev` works out of the
    // box. Never reached in production because of the throw above.
    cachedKey = new TextEncoder().encode("catalogvalue-development-secret-do-not-use-in-production");
    return cachedKey;
  }
  cachedKey = new TextEncoder().encode(secret);
  return cachedKey;
}

export async function createSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ email: payload.email, role: payload.role })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.userId)
    .setIssuedAt()
    .setIssuer("catalogvalue")
    .setAudience("catalogvalue")
    .setExpirationTime(`${MAX_AGE_SECONDS}s`)
    .sign(secretKey());
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(), {
      issuer: "catalogvalue",
      audience: "catalogvalue",
    });
    if (!payload.sub || typeof payload.email !== "string") return null;
    const role = payload.role === "admin" ? "admin" : "user";
    return { userId: payload.sub, email: payload.email, role };
  } catch {
    return null;
  }
}

export async function setSessionCookie(payload: SessionPayload): Promise<void> {
  const token = await createSessionToken(payload);
  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

/** Current session, or null. Safe to call from server components and routes. */
export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

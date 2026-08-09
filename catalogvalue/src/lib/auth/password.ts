/**
 * Password hashing and policy.
 *
 * bcrypt with cost 12 — pure-JS implementation so there is no native build step
 * on Vercel/Cloudflare-style deployments. Comparison is constant-time inside
 * bcrypt.compare.
 */

import bcrypt from "bcryptjs";

const COST = 12;

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, COST);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    return false;
  }
}

export interface PasswordCheck {
  ok: boolean;
  message: string | null;
}

/**
 * Length-first policy. Long passphrases beat short complex ones, and forced
 * symbol rules mostly produce predictable substitutions.
 */
export function checkPasswordStrength(password: string): PasswordCheck {
  if (password.length < 10) return { ok: false, message: "Use at least 10 characters." };
  if (password.length > 200) return { ok: false, message: "Password must be under 200 characters." };

  const common = [
    "password",
    "12345678",
    "qwertyuiop",
    "letmein",
    "iloveyou",
    "welcome1",
    "catalogvalue",
    "spotify",
  ];
  const lower = password.toLowerCase();
  if (common.some((c) => lower.includes(c))) {
    return { ok: false, message: "That password contains a very common phrase. Choose something less guessable." };
  }
  if (/^(.)\1+$/.test(password)) {
    return { ok: false, message: "That password is a single repeated character." };
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  if (password.length < 16 && classes < 2) {
    return { ok: false, message: "Mix in another character type, or use a longer passphrase." };
  }
  return { ok: true, message: null };
}

/** Trim + lowercase, and a conservative RFC-ish shape check. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

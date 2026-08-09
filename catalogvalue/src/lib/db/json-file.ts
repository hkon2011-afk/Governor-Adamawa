/**
 * Development-only repository backed by a JSON file.
 *
 * Its purpose is to let anyone clone the repo and run `npm run dev` without
 * standing up PostgreSQL first. It is NOT production-grade: writes are
 * serialised through a single in-process mutex, there are no transactions, and
 * concurrent server instances would clobber each other. The admin panel and the
 * boot log both say so when this adapter is active.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type { ValuationResult } from "@/lib/valuation/types";
import {
  summarise,
  type Repository,
  type ShareRecord,
  type UsageStats,
  type UserRecord,
  type ValuationRecord,
  type ValuationSummary,
} from "./index";

interface Store {
  users: UserRecord[];
  valuations: ValuationRecord[];
  shares: ShareRecord[];
  config: Record<string, unknown>;
  events: { event: string; userId: string | null; artistId: string | null; metadata: unknown; createdAt: string }[];
  rateLimits: Record<string, number>;
}

const EMPTY: Store = { users: [], valuations: [], shares: [], config: {}, events: [], rateLimits: {} };

export class JsonFileRepository implements Repository {
  readonly kind = "json-file" as const;
  readonly durable = false;
  private store: Store = structuredClone(EMPTY);
  private file: string;
  private writeChain: Promise<void> = Promise.resolve();
  private ready = false;

  constructor(dir: string) {
    this.file = path.join(process.cwd(), dir, "catalogvalue.json");
  }

  async init(): Promise<void> {
    if (this.ready) return;
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await readFile(this.file, "utf8");
      this.store = { ...structuredClone(EMPTY), ...(JSON.parse(raw) as Store) };
    } catch {
      this.store = structuredClone(EMPTY);
      await this.flush();
    }
    this.ready = true;
    if (process.env.NODE_ENV !== "test") {
      console.warn(
        "[CatalogValue] DATABASE_URL is not set — using the development JSON-file store. Data is not durable and this must not be used in production.",
      );
    }
  }

  /** Serialise writes so two concurrent requests cannot interleave a read-modify-write. */
  private flush(): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await writeFile(this.file, JSON.stringify(this.store, null, 2), "utf8");
    });
    return this.writeChain;
  }

  // --- Users ---------------------------------------------------------------

  async createUser(input: { email: string; name: string | null; passwordHash: string; role: "user" | "admin" }): Promise<UserRecord> {
    const existing = await this.findUserByEmail(input.email);
    if (existing) throw new Error("duplicate_email");
    const user: UserRecord = {
      id: randomUUID(),
      email: input.email,
      name: input.name,
      passwordHash: input.passwordHash,
      role: input.role,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
    };
    this.store.users.push(user);
    await this.flush();
    return user;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const lower = email.toLowerCase();
    return this.store.users.find((u) => u.email.toLowerCase() === lower) ?? null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.store.users.find((u) => u.id === id) ?? null;
  }

  async markLogin(id: string): Promise<void> {
    const user = this.store.users.find((u) => u.id === id);
    if (user) {
      user.lastLoginAt = new Date().toISOString();
      await this.flush();
    }
  }

  async listUsers(limit = 100): Promise<UserRecord[]> {
    return [...this.store.users].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  async setUserRole(id: string, role: "user" | "admin"): Promise<void> {
    const user = this.store.users.find((u) => u.id === id);
    if (user) {
      user.role = role;
      await this.flush();
    }
  }

  async countUsers(): Promise<number> {
    return this.store.users.length;
  }

  // --- Valuations ----------------------------------------------------------

  async saveValuation(userId: string | null, result: ValuationResult): Promise<ValuationRecord> {
    const id = randomUUID();
    const record: ValuationRecord = {
      ...summarise(result, userId),
      id,
      createdAt: new Date().toISOString(),
      result: { ...result, id },
    };
    this.store.valuations.push(record);
    await this.flush();
    return record;
  }

  async getValuation(id: string): Promise<ValuationRecord | null> {
    return this.store.valuations.find((v) => v.id === id) ?? null;
  }

  async listValuations(userId: string, limit = 50): Promise<ValuationSummary[]> {
    return this.store.valuations
      .filter((v) => v.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(stripResult);
  }

  async listValuationsForArtist(userId: string, artistId: string, limit = 100): Promise<ValuationSummary[]> {
    return this.store.valuations
      .filter((v) => v.userId === userId && v.spotifyArtistId === artistId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
      .map(stripResult);
  }

  async deleteValuation(id: string, userId: string): Promise<boolean> {
    const before = this.store.valuations.length;
    this.store.valuations = this.store.valuations.filter((v) => !(v.id === id && v.userId === userId));
    const changed = this.store.valuations.length !== before;
    if (changed) await this.flush();
    return changed;
  }

  // --- Shares --------------------------------------------------------------

  async createShare(valuationId: string, userId: string | null, expiresAt: string | null): Promise<ShareRecord> {
    const share: ShareRecord = {
      token: randomBytes(24).toString("base64url"),
      valuationId,
      createdBy: userId,
      createdAt: new Date().toISOString(),
      expiresAt,
      revoked: false,
      viewCount: 0,
    };
    this.store.shares.push(share);
    await this.flush();
    return share;
  }

  async getShare(token: string): Promise<ShareRecord | null> {
    const share = this.store.shares.find((s) => s.token === token);
    if (!share || share.revoked) return null;
    if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) return null;
    return share;
  }

  async recordShareView(token: string): Promise<void> {
    const share = this.store.shares.find((s) => s.token === token);
    if (share) {
      share.viewCount++;
      await this.flush();
    }
  }

  async revokeShare(token: string, userId: string): Promise<boolean> {
    const share = this.store.shares.find((s) => s.token === token && s.createdBy === userId);
    if (!share) return false;
    share.revoked = true;
    await this.flush();
    return true;
  }

  // --- Config --------------------------------------------------------------

  async getConfig<T = unknown>(key: string): Promise<T | null> {
    return (this.store.config[key] as T) ?? null;
  }

  async setConfig(key: string, value: unknown): Promise<void> {
    this.store.config[key] = value;
    await this.flush();
  }

  // --- Telemetry -----------------------------------------------------------

  async recordEvent(event: string, userId: string | null, artistId: string | null, metadata?: Record<string, unknown>): Promise<void> {
    this.store.events.push({ event, userId, artistId, metadata: metadata ?? null, createdAt: new Date().toISOString() });
    // Keep the dev file from growing without bound.
    if (this.store.events.length > 5000) this.store.events = this.store.events.slice(-2500);
    await this.flush();
  }

  async getUsageStats(): Promise<UsageStats> {
    const now = Date.now();
    const since = (days: number) => now - days * 86_400_000;
    const vals = this.store.valuations;

    const counts = new Map<string, { artistName: string; spotifyArtistId: string; count: number }>();
    for (const v of vals) {
      const entry = counts.get(v.spotifyArtistId) ?? {
        artistName: v.artistName,
        spotifyArtistId: v.spotifyArtistId,
        count: 0,
      };
      entry.count++;
      counts.set(v.spotifyArtistId, entry);
    }

    const byDay = new Map<string, number>();
    for (const v of vals) {
      if (Date.parse(v.createdAt) < since(30)) continue;
      const day = v.createdAt.slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }

    return {
      totalValuations: vals.length,
      valuationsLast7Days: vals.filter((v) => Date.parse(v.createdAt) >= since(7)).length,
      valuationsLast30Days: vals.filter((v) => Date.parse(v.createdAt) >= since(30)).length,
      totalUsers: this.store.users.length,
      usersLast30Days: this.store.users.filter((u) => Date.parse(u.createdAt) >= since(30)).length,
      topArtists: [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      eventsByDay: [...byDay.entries()].sort().map(([day, count]) => ({ day, count })),
    };
  }

  // --- Rate limiting -------------------------------------------------------

  async hitRateLimit(bucket: string, windowSeconds: number, limit: number) {
    const windowStart = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000;
    const key = `${bucket}:${windowStart}`;
    const hits = (this.store.rateLimits[key] ?? 0) + 1;
    this.store.rateLimits[key] = hits;

    // Drop stale windows.
    for (const k of Object.keys(this.store.rateLimits)) {
      const ts = Number(k.split(":").pop());
      if (Number.isFinite(ts) && ts < windowStart - windowSeconds * 1000 * 3) delete this.store.rateLimits[k];
    }
    await this.flush();

    return {
      allowed: hits <= limit,
      remaining: Math.max(0, limit - hits),
      resetAt: new Date(windowStart + windowSeconds * 1000).toISOString(),
    };
  }
}

function stripResult(v: ValuationRecord): ValuationSummary {
  const { result: _result, ...summary } = v;
  return summary;
}

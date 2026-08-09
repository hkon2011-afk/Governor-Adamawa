/**
 * Repository contract + adapter selection.
 *
 * PostgreSQL is the production store. When DATABASE_URL is absent the app falls
 * back to a JSON-file adapter so `npm run dev` works with zero infrastructure —
 * useful for evaluating the app, useless for production, and it says so loudly
 * in the admin panel.
 */

import type { ValuationResult } from "@/lib/valuation/types";

export interface UserRecord {
  id: string;
  email: string;
  name: string | null;
  passwordHash: string;
  role: "user" | "admin";
  createdAt: string;
  lastLoginAt: string | null;
}

export interface ValuationSummary {
  id: string;
  userId: string | null;
  spotifyArtistId: string;
  artistName: string;
  valueLow: number;
  valueBase: number;
  valueHigh: number;
  confidence: number;
  annualRevenue: number | null;
  dailyStreams: number | null;
  catalogSize: number;
  qualityScore: number | null;
  momentumScore: number | null;
  containsMockData: boolean;
  createdAt: string;
}

export interface ValuationRecord extends ValuationSummary {
  result: ValuationResult;
}

export interface ShareRecord {
  token: string;
  valuationId: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
  viewCount: number;
}

export interface UsageStats {
  totalValuations: number;
  valuationsLast7Days: number;
  valuationsLast30Days: number;
  totalUsers: number;
  usersLast30Days: number;
  topArtists: { artistName: string; spotifyArtistId: string; count: number }[];
  eventsByDay: { day: string; count: number }[];
}

export interface Repository {
  readonly kind: "postgres" | "json-file";
  readonly durable: boolean;

  init(): Promise<void>;

  // Users
  createUser(input: { email: string; name: string | null; passwordHash: string; role: "user" | "admin" }): Promise<UserRecord>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  markLogin(id: string): Promise<void>;
  listUsers(limit?: number): Promise<UserRecord[]>;
  setUserRole(id: string, role: "user" | "admin"): Promise<void>;
  countUsers(): Promise<number>;

  // Valuations
  saveValuation(userId: string | null, result: ValuationResult): Promise<ValuationRecord>;
  getValuation(id: string): Promise<ValuationRecord | null>;
  listValuations(userId: string, limit?: number): Promise<ValuationSummary[]>;
  listValuationsForArtist(userId: string, artistId: string, limit?: number): Promise<ValuationSummary[]>;
  deleteValuation(id: string, userId: string): Promise<boolean>;

  // Shares
  createShare(valuationId: string, userId: string | null, expiresAt: string | null): Promise<ShareRecord>;
  getShare(token: string): Promise<ShareRecord | null>;
  recordShareView(token: string): Promise<void>;
  revokeShare(token: string, userId: string): Promise<boolean>;

  // Config
  getConfig<T = unknown>(key: string): Promise<T | null>;
  setConfig(key: string, value: unknown, userId: string | null): Promise<void>;

  // Telemetry
  recordEvent(event: string, userId: string | null, artistId: string | null, metadata?: Record<string, unknown>): Promise<void>;
  getUsageStats(): Promise<UsageStats>;

  // Rate limiting
  hitRateLimit(bucket: string, windowSeconds: number, limit: number): Promise<{ allowed: boolean; remaining: number; resetAt: string }>;
}

let cached: Promise<Repository> | null = null;

export function getRepository(): Promise<Repository> {
  if (!cached) {
    cached = (async () => {
      const url = process.env.DATABASE_URL;
      if (url) {
        const { PostgresRepository } = await import("./postgres");
        const repo = new PostgresRepository(url);
        await repo.init();
        return repo;
      }
      const { JsonFileRepository } = await import("./json-file");
      const repo = new JsonFileRepository(process.env.DEV_DATA_DIR || ".data");
      await repo.init();
      return repo;
    })();
  }
  return cached;
}

/** Reset the memoised repository — used by tests. */
export function resetRepository(): void {
  cached = null;
}

export function summarise(result: ValuationResult, userId: string | null): Omit<ValuationSummary, "id" | "createdAt"> {
  return {
    userId,
    spotifyArtistId: result.artist.spotifyId,
    artistName: result.artist.name,
    valueLow: result.headline.low,
    valueBase: result.headline.base,
    valueHigh: result.headline.high,
    confidence: result.headline.confidence,
    annualRevenue: result.revenue.annualNet,
    dailyStreams: result.streams.daily,
    catalogSize: result.catalogSize,
    qualityScore: result.quality.score,
    momentumScore: result.momentum.score,
    containsMockData: result.containsMockData,
  };
}

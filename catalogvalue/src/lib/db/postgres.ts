/**
 * PostgreSQL repository. Parameterised queries throughout — no string
 * interpolation of user input anywhere in this file.
 */

import { Pool } from "pg";
import { readFile } from "node:fs/promises";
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

export class PostgresRepository implements Repository {
  readonly kind = "postgres" as const;
  readonly durable = true;
  private pool: Pool;
  private ready = false;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: Number(process.env.PGPOOL_MAX ?? 5),
      ssl:
        process.env.PGSSLMODE === "require" || /sslmode=require/.test(connectionString)
          ? { rejectUnauthorized: false }
          : undefined,
    });
  }

  async init(): Promise<void> {
    if (this.ready) return;
    // Apply the schema on boot. Every statement is IF NOT EXISTS / OR REPLACE,
    // so this is safe to run on every cold start.
    const schemaPath = path.join(process.cwd(), "db", "schema.sql");
    try {
      const sql = await readFile(schemaPath, "utf8");
      await this.pool.query(sql);
    } catch (err) {
      // In a deployed bundle db/schema.sql may not be present; the operator is
      // expected to have run the migration. Verify the core table exists so we
      // fail with a useful message rather than a confusing query error later.
      const check = await this.pool.query(
        "SELECT to_regclass('public.valuations') AS t",
      );
      if (!check.rows[0]?.t) {
        throw new Error(
          `Database schema is not initialised and db/schema.sql could not be read (${(err as Error).message}). Run \`npm run db:migrate\` or apply db/schema.sql manually.`,
        );
      }
    }
    this.ready = true;
  }

  // --- Users ---------------------------------------------------------------

  async createUser(input: { email: string; name: string | null; passwordHash: string; role: "user" | "admin" }): Promise<UserRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, password_hash, role, created_at, last_login_at`,
      [input.email, input.name, input.passwordHash, input.role],
    );
    return mapUser(rows[0]);
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT id, email, name, password_hash, role, created_at, last_login_at
       FROM users WHERE email_lower = lower($1) LIMIT 1`,
      [email],
    );
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.pool.query(
      `SELECT id, email, name, password_hash, role, created_at, last_login_at
       FROM users WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async markLogin(id: string): Promise<void> {
    await this.pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [id]);
  }

  async listUsers(limit = 100): Promise<UserRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT id, email, name, password_hash, role, created_at, last_login_at
       FROM users ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    return rows.map(mapUser);
  }

  async setUserRole(id: string, role: "user" | "admin"): Promise<void> {
    await this.pool.query(`UPDATE users SET role = $2 WHERE id = $1`, [id, role]);
  }

  async countUsers(): Promise<number> {
    const { rows } = await this.pool.query(`SELECT count(*)::int AS c FROM users`);
    return rows[0]?.c ?? 0;
  }

  // --- Valuations ----------------------------------------------------------

  async saveValuation(userId: string | null, result: ValuationResult): Promise<ValuationRecord> {
    const s = summarise(result, userId);
    const { rows } = await this.pool.query(
      `INSERT INTO valuations
         (user_id, spotify_artist_id, artist_name, value_low, value_base, value_high,
          confidence, annual_revenue, daily_streams, catalog_size, quality_score,
          momentum_score, contains_mock_data, result)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id, created_at`,
      [
        userId,
        s.spotifyArtistId,
        s.artistName,
        s.valueLow,
        s.valueBase,
        s.valueHigh,
        s.confidence,
        s.annualRevenue,
        s.dailyStreams,
        s.catalogSize,
        s.qualityScore,
        s.momentumScore,
        s.containsMockData,
        JSON.stringify({ ...result, id: undefined }),
      ],
    );
    const id: string = rows[0].id;
    const createdAt: string = new Date(rows[0].created_at).toISOString();
    const stored: ValuationResult = { ...result, id };
    // Persist the canonical id inside the document too, so exports match.
    await this.pool.query(`UPDATE valuations SET result = $2 WHERE id = $1`, [id, JSON.stringify(stored)]);
    return { ...s, id, createdAt, result: stored };
  }

  async getValuation(id: string): Promise<ValuationRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.pool.query(`SELECT * FROM valuations WHERE id = $1 LIMIT 1`, [id]);
    return rows[0] ? mapValuation(rows[0]) : null;
  }

  async listValuations(userId: string, limit = 50): Promise<ValuationSummary[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.pool.query(
      `SELECT id, user_id, spotify_artist_id, artist_name, value_low, value_base, value_high,
              confidence, annual_revenue, daily_streams, catalog_size, quality_score,
              momentum_score, contains_mock_data, created_at
       FROM valuations WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map(mapSummary);
  }

  async listValuationsForArtist(userId: string, artistId: string, limit = 100): Promise<ValuationSummary[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.pool.query(
      `SELECT id, user_id, spotify_artist_id, artist_name, value_low, value_base, value_high,
              confidence, annual_revenue, daily_streams, catalog_size, quality_score,
              momentum_score, contains_mock_data, created_at
       FROM valuations WHERE user_id = $1 AND spotify_artist_id = $2
       ORDER BY created_at ASC LIMIT $3`,
      [userId, artistId, limit],
    );
    return rows.map(mapSummary);
  }

  async deleteValuation(id: string, userId: string): Promise<boolean> {
    if (!isUuid(id) || !isUuid(userId)) return false;
    const res = await this.pool.query(`DELETE FROM valuations WHERE id = $1 AND user_id = $2`, [id, userId]);
    return (res.rowCount ?? 0) > 0;
  }

  // --- Shares --------------------------------------------------------------

  async createShare(valuationId: string, userId: string | null, expiresAt: string | null): Promise<ShareRecord> {
    const token = randomBytes(24).toString("base64url");
    const { rows } = await this.pool.query(
      `INSERT INTO valuation_shares (token, valuation_id, created_by, expires_at)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [token, valuationId, userId, expiresAt],
    );
    return mapShare(rows[0]);
  }

  async getShare(token: string): Promise<ShareRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM valuation_shares
       WHERE token = $1 AND revoked = FALSE AND (expires_at IS NULL OR expires_at > now())
       LIMIT 1`,
      [token],
    );
    return rows[0] ? mapShare(rows[0]) : null;
  }

  async recordShareView(token: string): Promise<void> {
    await this.pool.query(`UPDATE valuation_shares SET view_count = view_count + 1 WHERE token = $1`, [token]);
  }

  async revokeShare(token: string, userId: string): Promise<boolean> {
    if (!isUuid(userId)) return false;
    const res = await this.pool.query(
      `UPDATE valuation_shares SET revoked = TRUE WHERE token = $1 AND created_by = $2`,
      [token, userId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // --- Config --------------------------------------------------------------

  async getConfig<T = unknown>(key: string): Promise<T | null> {
    const { rows } = await this.pool.query(`SELECT value FROM app_config WHERE key = $1`, [key]);
    return rows[0] ? (rows[0].value as T) : null;
  }

  async setConfig(key: string, value: unknown, userId: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_config (key, value, updated_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), userId],
    );
  }

  // --- Telemetry -----------------------------------------------------------

  async recordEvent(event: string, userId: string | null, artistId: string | null, metadata?: Record<string, unknown>): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage_events (user_id, event, artist_id, metadata) VALUES ($1,$2,$3,$4)`,
      [userId, event, artistId, metadata ? JSON.stringify(metadata) : null],
    );
  }

  async getUsageStats(): Promise<UsageStats> {
    const [totals, users, topArtists, byDay] = await Promise.all([
      this.pool.query(
        `SELECT
           count(*)::int AS total,
           count(*) FILTER (WHERE created_at > now() - interval '7 days')::int  AS last7,
           count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last30
         FROM valuations`,
      ),
      this.pool.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last30
         FROM users`,
      ),
      this.pool.query(
        `SELECT artist_name, spotify_artist_id, count(*)::int AS c
         FROM valuations GROUP BY artist_name, spotify_artist_id ORDER BY c DESC LIMIT 10`,
      ),
      this.pool.query(
        `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS c
         FROM valuations WHERE created_at > now() - interval '30 days'
         GROUP BY 1 ORDER BY 1`,
      ),
    ]);

    return {
      totalValuations: totals.rows[0]?.total ?? 0,
      valuationsLast7Days: totals.rows[0]?.last7 ?? 0,
      valuationsLast30Days: totals.rows[0]?.last30 ?? 0,
      totalUsers: users.rows[0]?.total ?? 0,
      usersLast30Days: users.rows[0]?.last30 ?? 0,
      topArtists: topArtists.rows.map((r) => ({
        artistName: r.artist_name,
        spotifyArtistId: r.spotify_artist_id,
        count: r.c,
      })),
      eventsByDay: byDay.rows.map((r) => ({ day: r.day, count: r.c })),
    };
  }

  // --- Rate limiting -------------------------------------------------------

  async hitRateLimit(bucket: string, windowSeconds: number, limit: number) {
    const windowStart = new Date(Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000);
    const { rows } = await this.pool.query(
      `INSERT INTO rate_limits (bucket, window_start, hits) VALUES ($1, $2, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_limits.hits + 1
       RETURNING hits`,
      [bucket, windowStart],
    );
    const hits: number = rows[0]?.hits ?? 1;
    const resetAt = new Date(windowStart.getTime() + windowSeconds * 1000).toISOString();
    return { allowed: hits <= limit, remaining: Math.max(0, limit - hits), resetAt };
  }
}

// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapUser(row: any): UserRecord {
  return {
    id: row.id,
    email: row.email,
    name: row.name ?? null,
    passwordHash: row.password_hash,
    role: row.role,
    createdAt: new Date(row.created_at).toISOString(),
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
  };
}

function mapSummary(row: any): ValuationSummary {
  return {
    id: row.id,
    userId: row.user_id ?? null,
    spotifyArtistId: row.spotify_artist_id,
    artistName: row.artist_name,
    valueLow: Number(row.value_low),
    valueBase: Number(row.value_base),
    valueHigh: Number(row.value_high),
    confidence: row.confidence,
    annualRevenue: row.annual_revenue === null ? null : Number(row.annual_revenue),
    dailyStreams: row.daily_streams === null ? null : Number(row.daily_streams),
    catalogSize: row.catalog_size,
    qualityScore: row.quality_score,
    momentumScore: row.momentum_score,
    containsMockData: row.contains_mock_data,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function mapValuation(row: any): ValuationRecord {
  return { ...mapSummary(row), result: row.result as ValuationResult };
}

function mapShare(row: any): ShareRecord {
  return {
    token: row.token,
    valuationId: row.valuation_id,
    createdBy: row.created_by ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    revoked: row.revoked,
    viewCount: row.view_count,
  };
}

export { randomUUID };

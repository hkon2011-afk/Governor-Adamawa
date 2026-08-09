/**
 * Streaming data from a user-supplied CSV export.
 *
 * This is the legitimate route to real stream counts: the rights holder
 * downloads their own numbers from Spotify for Artists (or a distributor
 * dashboard) and uploads them here. No scraping, no private endpoints, no
 * credential sharing — the user supplies data they already own.
 *
 * Two shapes are accepted:
 *
 *   Per-track totals
 *     track,streams
 *     track,date,streams          (a daily series, grouped per track)
 *
 *   Column names are matched case-insensitively and tolerate the variations
 *   Spotify for Artists and common distributors use.
 */

import type { CatalogTrack, DailyStreamPoint } from "@/lib/valuation/types";
import type { ProviderDescriptor, StreamingHistoryProvider, TrackStreamData } from "../types";

export interface CsvRow {
  track: string;
  isrc: string | null;
  date: string | null;
  streams: number;
}

export interface CsvParseResult {
  rows: CsvRow[];
  errors: string[];
  /** Column headers as detected, for the confirmation UI. */
  detected: { track: string | null; isrc: string | null; date: string | null; streams: string | null };
}

const TRACK_KEYS = ["track", "track name", "song", "song name", "title", "track title"];
const ISRC_KEYS = ["isrc", "isrc code"];
const DATE_KEYS = ["date", "day", "stream date", "reporting date"];
const STREAM_KEYS = ["streams", "stream count", "plays", "total streams", "spotify streams", "quantity"];

/** Small, dependency-free RFC-4180-ish CSV parser (handles quotes and commas). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function parseStreamingCsv(text: string, maxRows = 200_000): CsvParseResult {
  const errors: string[] = [];
  const table = parseCsv(text);
  const detected = { track: null as string | null, isrc: null as string | null, date: null as string | null, streams: null as string | null };

  if (table.length < 2) {
    return { rows: [], errors: ["The CSV needs a header row and at least one data row."], detected };
  }

  const header = table[0].map((h) => h.trim().toLowerCase());
  const findCol = (keys: string[]) => header.findIndex((h) => keys.includes(h));

  const trackCol = findCol(TRACK_KEYS);
  const isrcCol = findCol(ISRC_KEYS);
  const dateCol = findCol(DATE_KEYS);
  const streamsCol = findCol(STREAM_KEYS);

  detected.track = trackCol >= 0 ? table[0][trackCol] : null;
  detected.isrc = isrcCol >= 0 ? table[0][isrcCol] : null;
  detected.date = dateCol >= 0 ? table[0][dateCol] : null;
  detected.streams = streamsCol >= 0 ? table[0][streamsCol] : null;

  if (streamsCol < 0) {
    errors.push(`No streams column found. Expected one of: ${STREAM_KEYS.join(", ")}.`);
  }
  if (trackCol < 0 && isrcCol < 0) {
    errors.push(`No track or ISRC column found. Expected one of: ${[...TRACK_KEYS, ...ISRC_KEYS].join(", ")}.`);
  }
  if (errors.length > 0) return { rows: [], errors, detected };

  const rows: CsvRow[] = [];
  for (let i = 1; i < table.length && rows.length < maxRows; i++) {
    const cells = table[i];
    const rawStreams = (cells[streamsCol] ?? "").replace(/[,\s]/g, "");
    const streams = Number(rawStreams);
    if (!Number.isFinite(streams) || streams < 0) continue;

    const date = dateCol >= 0 ? normaliseDate(cells[dateCol]) : null;
    rows.push({
      track: trackCol >= 0 ? (cells[trackCol] ?? "").trim() : "",
      isrc: isrcCol >= 0 ? (cells[isrcCol] ?? "").trim().toUpperCase() || null : null,
      date,
      streams,
    });
  }

  if (rows.length === 0) errors.push("No usable data rows were found in the CSV.");
  return { rows, errors, detected };
}

function normaliseDate(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  // ISO already
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  // DD/MM/YYYY or MM/DD/YYYY — ambiguous, so we only accept unambiguous ISO or
  // the YYYY/MM/DD form rather than guessing and silently shifting the series.
  if (/^\d{4}\/\d{2}\/\d{2}$/.test(v)) return v.replace(/\//g, "-");
  const parsed = Date.parse(v);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

export class CsvStreamingProvider implements StreamingHistoryProvider {
  constructor(
    private readonly rows: CsvRow[],
    private readonly label = "Spotify for Artists CSV (user upload)",
  ) {}

  describe(): ProviderDescriptor {
    return {
      id: "user-csv",
      label: this.label,
      kind: "streaming-history",
      provenance: "ACTUAL",
      reliability: 0.9,
      supplies: ["track.dailyStreams", "track.history", "track.totalStreams"],
      missing: ["monthly listeners", "territory split", "save rate", "playlist adds"],
      isMock: false,
    };
  }

  isConfigured(): boolean {
    return this.rows.length > 0;
  }

  async getStreamData(_artistId: string, tracks: CatalogTrack[]): Promise<Map<string, TrackStreamData>> {
    const byIsrc = new Map<string, CatalogTrack>();
    // Title matching is a fallback, and titles are not unique. Where two tracks
    // in the catalogue normalise to the same title we mark the name ambiguous
    // and refuse to match on it: attributing a row to the wrong recording would
    // silently corrupt that track's valuation, which is worse than having no
    // data for it. ISRC matching is unaffected.
    const byName = new Map<string, CatalogTrack | "AMBIGUOUS">();
    for (const t of tracks) {
      if (t.isrc) byIsrc.set(t.isrc.toUpperCase(), t);
      const key = normalise(t.name);
      byName.set(key, byName.has(key) ? "AMBIGUOUS" : t);
    }

    const grouped = new Map<string, { points: DailyStreamPoint[]; total: number }>();

    for (const row of this.rows) {
      const byNameMatch = byName.get(normalise(row.track));
      const match =
        (row.isrc ? byIsrc.get(row.isrc) : undefined) ??
        (byNameMatch === "AMBIGUOUS" ? undefined : byNameMatch);
      if (!match) continue;
      const entry = grouped.get(match.spotifyId) ?? { points: [], total: 0 };
      if (row.date) entry.points.push({ date: row.date, streams: row.streams });
      entry.total += row.streams;
      grouped.set(match.spotifyId, entry);
    }

    const out = new Map<string, TrackStreamData>();
    for (const [trackId, entry] of grouped) {
      const points = entry.points.sort((a, b) => a.date.localeCompare(b.date));
      // With a daily series, the current rate is the recent average — far more
      // robust than the last single day. With totals only, we cannot derive a
      // daily rate at all and say so by leaving it null.
      let dailyStreams: number | null = null;
      if (points.length >= 7) {
        const recent = points.slice(-7);
        dailyStreams = recent.reduce((a, p) => a + p.streams, 0) / recent.length;
      } else if (points.length > 0) {
        dailyStreams = points.reduce((a, p) => a + p.streams, 0) / points.length;
      }

      out.set(trackId, {
        trackId,
        dailyStreams,
        totalStreams: points.length > 0 ? null : entry.total,
        history: points,
      });
    }
    return out;
  }
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

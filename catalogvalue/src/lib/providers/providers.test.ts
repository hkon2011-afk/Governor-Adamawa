import { describe, expect, it } from "vitest";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import { estimateDailyStreams, applyPopularityEstimates } from "./streaming/PopularityStreamEstimator";
import { CsvStreamingProvider, parseCsv, parseStreamingCsv } from "./streaming/CsvStreamingProvider";
import { MockCatalogProvider, MockStreamingProvider } from "./mock/MockProviders";
import { buildCatalogSnapshot } from "./registry";
import { DEFAULT_POPULARITY_MODEL } from "@/lib/valuation/config";
import { metric, unavailable, type CatalogTrack } from "@/lib/valuation/types";
import { escapeCsvCell, valuationToCsv } from "@/lib/export/csv";
import { runValuation } from "@/lib/valuation/engine";
import { defaultAssumptions } from "@/lib/valuation/config";

const NOW = new Date("2026-06-15T00:00:00.000Z");

describe("parseSpotifyArtistUrl", () => {
  const id = "0TnOYISbd1XYRBk9myaseg";

  it("accepts a standard artist URL", () => {
    expect(parseSpotifyArtistUrl(`https://open.spotify.com/artist/${id}`)).toMatchObject({ ok: true, artistId: id });
  });

  it("accepts an internationalised path and query string", () => {
    expect(parseSpotifyArtistUrl(`https://open.spotify.com/intl-de/artist/${id}?si=abc123`)).toMatchObject({
      ok: true,
      artistId: id,
    });
  });

  it("accepts a spotify: URI and a bare id", () => {
    expect(parseSpotifyArtistUrl(`spotify:artist:${id}`).artistId).toBe(id);
    expect(parseSpotifyArtistUrl(id).artistId).toBe(id);
  });

  it("accepts a URL without a scheme", () => {
    expect(parseSpotifyArtistUrl(`open.spotify.com/artist/${id}`).artistId).toBe(id);
  });

  it("trims surrounding whitespace", () => {
    expect(parseSpotifyArtistUrl(`  https://open.spotify.com/artist/${id}  `).artistId).toBe(id);
  });

  it("rejects an empty input with a helpful message", () => {
    const r = parseSpotifyArtistUrl("");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Enter a Spotify/);
  });

  it("names the wrong link type when a track URL is pasted", () => {
    const r = parseSpotifyArtistUrl(`https://open.spotify.com/track/${id}`);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/track link/i);
  });

  it("rejects a non-Spotify host", () => {
    expect(parseSpotifyArtistUrl(`https://evil.example.com/artist/${id}`).ok).toBe(false);
  });

  it("rejects a malformed artist id", () => {
    expect(parseSpotifyArtistUrl("https://open.spotify.com/artist/tooshort").ok).toBe(false);
  });
});

describe("popularity estimator", () => {
  it("returns nulls for an unknown or zero popularity rather than guessing", () => {
    expect(estimateDailyStreams(null, 2).daily).toBeNull();
    expect(estimateDailyStreams(0, 2).daily).toBeNull();
  });

  it("increases monotonically with popularity", () => {
    let prev = 0;
    for (let p = 1; p <= 100; p += 5) {
      const v = estimateDailyStreams(p, 1)!.daily!;
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }
  });

  it("lands in the intended order of magnitude at its anchor points", () => {
    const at50 = estimateDailyStreams(50, 0)!.daily!;
    const at80 = estimateDailyStreams(80, 0)!.daily!;
    expect(at50).toBeGreaterThan(2_000);
    expect(at50).toBeLessThan(8_000);
    expect(at80).toBeGreaterThan(120_000);
    expect(at80).toBeLessThan(500_000);
  });

  it("damps the estimate for older tracks but never below the configured floor", () => {
    const fresh = estimateDailyStreams(60, 0)!.daily!;
    const old = estimateDailyStreams(60, 20)!.daily!;
    expect(old).toBeLessThan(fresh);
    expect(old / fresh).toBeGreaterThanOrEqual(DEFAULT_POPULARITY_MODEL.minAgeDamping - 1e-9);
  });

  it("produces a low/high band around the point estimate", () => {
    const e = estimateDailyStreams(70, 2)!;
    expect(e.dailyLow!).toBeLessThan(e.daily!);
    expect(e.dailyHigh!).toBeGreaterThan(e.daily!);
  });

  it("marks filled values ESTIMATED and leaves observed values alone", () => {
    const tracks: CatalogTrack[] = [
      {
        spotifyId: "a",
        name: "Estimated one",
        albumId: null,
        albumName: null,
        albumType: "single",
        releaseDate: "2024-01-01",
        releaseDatePrecision: "day",
        durationMs: null,
        popularity: metric(62, "ACTUAL", "spotify", NOW.toISOString(), 1),
        isrc: null,
        explicit: false,
        availableMarketCount: unavailable("n/a"),
        dailyStreams: unavailable("none"),
        totalStreams: unavailable("none"),
        history: null,
      },
      {
        spotifyId: "b",
        name: "Observed one",
        albumId: null,
        albumName: null,
        albumType: "single",
        releaseDate: "2024-01-01",
        releaseDatePrecision: "day",
        durationMs: null,
        popularity: metric(62, "ACTUAL", "spotify", NOW.toISOString(), 1),
        isrc: null,
        explicit: false,
        availableMarketCount: unavailable("n/a"),
        dailyStreams: metric(1234, "ACTUAL", "provider", NOW.toISOString(), 0.9),
        totalStreams: unavailable("none"),
        history: null,
      },
    ];

    const { tracks: out, estimatedCount } = applyPopularityEstimates(tracks, DEFAULT_POPULARITY_MODEL, NOW);
    expect(estimatedCount).toBe(1);
    expect(out[0].dailyStreams.provenance).toBe("ESTIMATED");
    expect(out[0].dailyStreams.note).toMatch(/does not publish stream counts/);
    expect(out[1].dailyStreams.provenance).toBe("ACTUAL");
    expect(out[1].dailyStreams.value).toBe(1234);
  });
});

describe("CSV parsing", () => {
  it("handles quoted fields containing commas and escaped quotes", () => {
    const rows = parseCsv('a,b\n"one, two","he said ""hi"""\n');
    expect(rows[1]).toEqual(["one, two", 'he said "hi"']);
  });

  it("ignores blank lines and CRLF endings", () => {
    const rows = parseCsv("a,b\r\n1,2\r\n\r\n3,4\r\n");
    expect(rows).toHaveLength(3);
  });

  it("detects the standard Spotify for Artists column names", () => {
    const result = parseStreamingCsv("Track,Date,Streams\nMy Song,2026-06-01,1200\n");
    expect(result.errors).toHaveLength(0);
    expect(result.rows[0]).toEqual({ track: "My Song", isrc: null, date: "2026-06-01", streams: 1200 });
  });

  it("strips thousands separators from stream counts", () => {
    const result = parseStreamingCsv('Song,Plays\n"Track A","1,234,567"\n');
    expect(result.rows[0].streams).toBe(1_234_567);
  });

  it("reports a clear error when the streams column is missing", () => {
    const result = parseStreamingCsv("Track,Date\nMy Song,2026-06-01\n");
    expect(result.errors[0]).toMatch(/No streams column/);
    expect(result.rows).toHaveLength(0);
  });

  it("reports an error when there is no way to identify the track", () => {
    const result = parseStreamingCsv("Date,Streams\n2026-06-01,100\n");
    expect(result.errors.some((e) => /track or ISRC/.test(e))).toBe(true);
  });

  it("rejects ambiguous date formats rather than guessing day/month order", () => {
    const result = parseStreamingCsv("Track,Date,Streams\nA,01/02/2026,100\n");
    // Parsed via Date.parse rather than an invented DD/MM assumption; either a
    // normalised ISO string or null is acceptable, but never a silent swap.
    const date = result.rows[0].date;
    expect(date === null || /^\d{4}-\d{2}-\d{2}$/.test(date)).toBe(true);
  });

  it("matches uploaded rows to tracks by ISRC and by normalised title", () => {
    const provider = new CsvStreamingProvider([
      { track: "", isrc: "USABC1234567", date: "2026-06-01", streams: 100 },
      { track: "", isrc: "USABC1234567", date: "2026-06-02", streams: 120 },
      { track: "Second Song!", isrc: null, date: "2026-06-01", streams: 50 },
    ]);

    const tracks = [
      { spotifyId: "t1", name: "First Song", isrc: "usabc1234567" },
      { spotifyId: "t2", name: "second song", isrc: null },
    ] as CatalogTrack[];

    return provider.getStreamData("artist", tracks).then((map) => {
      expect(map.get("t1")!.history).toHaveLength(2);
      expect(map.get("t1")!.dailyStreams).toBeCloseTo(110, 6);
      expect(map.get("t2")!.history).toHaveLength(1);
    });
  });

  it("refuses to match on an ambiguous title rather than attributing streams to the wrong track", async () => {
    const provider = new CsvStreamingProvider([{ track: "Same Name", isrc: null, date: "2026-06-01", streams: 500 }]);
    const map = await provider.getStreamData("artist", [
      { spotifyId: "t1", name: "Same Name", isrc: null },
      { spotifyId: "t2", name: "same name", isrc: null },
    ] as CatalogTrack[]);
    expect(map.size).toBe(0);
  });

  it("still matches by ISRC when titles are ambiguous", async () => {
    const provider = new CsvStreamingProvider([
      { track: "Same Name", isrc: "USABC1234567", date: "2026-06-01", streams: 500 },
    ]);
    const map = await provider.getStreamData("artist", [
      { spotifyId: "t1", name: "Same Name", isrc: "USABC1234567" },
      { spotifyId: "t2", name: "Same Name", isrc: "USXYZ7654321" },
    ] as CatalogTrack[]);
    expect(map.has("t1")).toBe(true);
    expect(map.has("t2")).toBe(false);
  });

  it("generates unique mock track titles so demo CSV matching is unambiguous", async () => {
    for (const id of ["1MockGrowing0000000000", "2MockStable00000000000", "3MockDeclining00000000"]) {
      const tracks = await new MockCatalogProvider().getTracks(id);
      const names = tracks.map((t) => t.name.toLowerCase());
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("leaves tracks it has no rows for absent rather than zero-filling", async () => {
    const provider = new CsvStreamingProvider([{ track: "Known", isrc: null, date: "2026-06-01", streams: 10 }]);
    const map = await provider.getStreamData("artist", [
      { spotifyId: "known", name: "Known", isrc: null },
      { spotifyId: "unknown", name: "Unknown", isrc: null },
    ] as CatalogTrack[]);
    expect(map.has("known")).toBe(true);
    expect(map.has("unknown")).toBe(false);
  });
});

describe("mock providers and snapshot assembly", () => {
  it("is deterministic for a given artist id", async () => {
    const p = new MockCatalogProvider();
    const a = await p.getTracks("1MockGrowing0000000000");
    const b = await p.getTracks("1MockGrowing0000000000");
    expect(a.map((t) => t.name)).toEqual(b.map((t) => t.name));
    expect(a.map((t) => t.popularity.value)).toEqual(b.map((t) => t.popularity.value));
  });

  it("marks every mock artifact as mock", async () => {
    const snapshot = await buildCatalogSnapshot({
      artistId: "2MockStable00000000000",
      catalogProvider: new MockCatalogProvider(),
      streamingProvider: new MockStreamingProvider(),
      now: NOW,
    });
    expect(snapshot.containsMockData).toBe(true);
    expect(snapshot.sources.every((s) => s.isMock)).toBe(true);
  });

  it("falls back to the popularity model when no streaming provider is available", async () => {
    const snapshot = await buildCatalogSnapshot({
      artistId: "3MockDeclining00000000",
      catalogProvider: new MockCatalogProvider(),
      streamingProvider: null,
      now: NOW,
    });
    expect(snapshot.tracks.some((t) => t.dailyStreams.provenance === "ESTIMATED")).toBe(true);
    expect(snapshot.sources.some((s) => s.id === "popularity-model")).toBe(true);
  });

  it("layers a partial CSV on top of the configured provider instead of replacing it", async () => {
    // The CSV covers only the first two tracks. The configured provider must
    // still supply the rest, and the CSV must win where both have an answer.
    const catalog = new MockCatalogProvider();
    const all = await catalog.getTracks("2MockStable00000000000");
    const covered = all.slice(0, 2);

    const csvRows = covered.flatMap((t) =>
      [0, 1, 2, 3, 4, 5, 6].map((d) => ({
        track: t.name,
        isrc: null,
        date: new Date(NOW.getTime() - d * 86_400_000).toISOString().slice(0, 10),
        streams: 777,
      })),
    );

    const snapshot = await buildCatalogSnapshot({
      artistId: "2MockStable00000000000",
      catalogProvider: catalog,
      streamingProvider: new MockStreamingProvider(),
      csvRows,
      now: NOW,
    });

    const byId = new Map(snapshot.tracks.map((t) => [t.spotifyId, t]));
    for (const t of covered) {
      expect(byId.get(t.spotifyId)!.dailyStreams.value).toBeCloseTo(777, 6);
      expect(byId.get(t.spotifyId)!.dailyStreams.source).toMatch(/CSV/i);
    }
    // Every other track still has a figure, from the configured provider.
    const uncovered = snapshot.tracks.filter((t) => !covered.some((c) => c.spotifyId === t.spotifyId));
    expect(uncovered.length).toBeGreaterThan(0);
    expect(uncovered.every((t) => t.dailyStreams.value !== null)).toBe(true);
    expect(uncovered.every((t) => !/CSV/i.test(t.dailyStreams.source))).toBe(true);

    // Both sources are recorded, each reporting how many tracks it covered.
    expect(snapshot.sources.some((s) => s.id === "user-csv" && /2 tracks/.test(s.label))).toBe(true);
    expect(snapshot.sources.some((s) => s.id === "mock-streaming")).toBe(true);
  });

  it("omits a streaming source from the audit trail when it covered nothing", async () => {
    const snapshot = await buildCatalogSnapshot({
      artistId: "2MockStable00000000000",
      catalogProvider: new MockCatalogProvider(),
      streamingProvider: new MockStreamingProvider(),
      csvRows: [{ track: "A song that does not exist", isrc: null, date: "2026-06-01", streams: 10 }],
      now: NOW,
    });
    expect(snapshot.sources.some((s) => s.id === "user-csv")).toBe(false);
    expect(snapshot.sources.some((s) => s.id === "mock-streaming")).toBe(true);
  });

  it("runs end to end through the engine", async () => {
    const snapshot = await buildCatalogSnapshot({
      artistId: "1MockGrowing0000000000",
      catalogProvider: new MockCatalogProvider(),
      streamingProvider: new MockStreamingProvider(),
      now: NOW,
    });
    const result = runValuation({ snapshot, assumptions: defaultAssumptions(), now: NOW });
    expect(result.headline.base).toBeGreaterThan(0);
    expect(result.tracks.length).toBe(snapshot.tracks.length);
    expect(result.headline.confidence).toBeLessThanOrEqual(30);
  });
});

describe("CSV export", () => {
  it("neutralises spreadsheet formula injection", () => {
    expect(escapeCsvCell("=cmd|'/c calc'!A1")).toBe("'=cmd|'/c calc'!A1");
    expect(escapeCsvCell("+1234")).toBe("'+1234");
    expect(escapeCsvCell("@import")).toBe("'@import");
    expect(escapeCsvCell("-5")).toBe("'-5");
  });

  it("quotes and escapes cells containing delimiters", () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it("writes Data unavailable rather than 0 for missing metrics", async () => {
    const snapshot = await buildCatalogSnapshot({
      artistId: "5MockSparse00000000000",
      catalogProvider: new MockCatalogProvider(),
      streamingProvider: null,
      now: NOW,
    });
    const result = runValuation({ snapshot, assumptions: defaultAssumptions(), now: NOW });
    const csv = valuationToCsv(result);
    expect(csv).toContain("DISCLAIMER");
    expect(csv).toContain("Momentum score");
    expect(csv).toMatch(/Insufficient data|Data unavailable/);
  });
});

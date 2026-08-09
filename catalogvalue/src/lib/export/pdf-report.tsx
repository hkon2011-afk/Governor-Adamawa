/**
 * Server-side PDF valuation report.
 *
 * Laid out to read like something a catalogue acquisition desk would circulate:
 * headline range and confidence up front, then the evidence, then the
 * assumptions and methodology, then the risks and the disclaimer. Built with
 * @react-pdf/renderer using the built-in Helvetica family so there are no font
 * files to ship and no network fetches at render time.
 */

import React from "react";
import { Document, Page, StyleSheet, Text, View, renderToBuffer } from "@react-pdf/renderer";
import type { ValuationResult } from "@/lib/valuation/types";
import { DISCLAIMER_TEXT } from "./csv";

const INK = "#0B1220";
const MUTED = "#5A6580";
const LINE = "#D9DFEA";
const ACCENT = "#123A6B";
const POSITIVE = "#1B6E4B";
const NEGATIVE = "#9A2C2C";
const PANEL = "#F4F6FA";

const styles = StyleSheet.create({
  page: { paddingTop: 42, paddingBottom: 56, paddingHorizontal: 42, fontSize: 9, fontFamily: "Helvetica", color: INK },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14 },
  brand: { fontSize: 13, fontFamily: "Helvetica-Bold", letterSpacing: 1.2, color: ACCENT },
  brandSub: { fontSize: 7.5, color: MUTED, letterSpacing: 0.8, marginTop: 2 },
  metaRight: { alignItems: "flex-end" },
  metaText: { fontSize: 7.5, color: MUTED },
  rule: { borderBottomWidth: 1, borderBottomColor: LINE, marginBottom: 14 },

  artistName: { fontSize: 22, fontFamily: "Helvetica-Bold", marginBottom: 2 },
  artistMeta: { fontSize: 8, color: MUTED, marginBottom: 14 },

  headlineBox: { backgroundColor: PANEL, borderWidth: 1, borderColor: LINE, borderRadius: 4, padding: 16, marginBottom: 16 },
  headlineLabel: { fontSize: 7.5, letterSpacing: 1.1, color: MUTED, marginBottom: 6 },
  headlineRange: { fontSize: 24, fontFamily: "Helvetica-Bold", color: ACCENT },
  headlineBase: { fontSize: 10, marginTop: 6, color: INK },

  sectionTitle: { fontSize: 10, fontFamily: "Helvetica-Bold", marginTop: 16, marginBottom: 8, letterSpacing: 0.6 },
  paragraph: { fontSize: 8.5, lineHeight: 1.5, color: INK, marginBottom: 6 },
  small: { fontSize: 7.5, color: MUTED, lineHeight: 1.45 },

  kpiGrid: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -4 },
  kpiCard: { width: "25%", paddingHorizontal: 4, marginBottom: 8 },
  kpiInner: { borderWidth: 1, borderColor: LINE, borderRadius: 3, padding: 8, minHeight: 46 },
  kpiLabel: { fontSize: 6.5, color: MUTED, letterSpacing: 0.6, marginBottom: 3 },
  kpiValue: { fontSize: 11, fontFamily: "Helvetica-Bold" },
  kpiNote: { fontSize: 6, color: MUTED, marginTop: 2 },

  table: { borderWidth: 1, borderColor: LINE, borderRadius: 3 },
  tr: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: LINE },
  trLast: { flexDirection: "row" },
  th: { fontSize: 6.8, fontFamily: "Helvetica-Bold", color: MUTED, padding: 5, letterSpacing: 0.4 },
  td: { fontSize: 7.4, padding: 5 },
  headRow: { backgroundColor: PANEL },

  bullet: { flexDirection: "row", marginBottom: 4 },
  bulletDot: { width: 10, fontSize: 8.5 },
  bulletText: { flex: 1, fontSize: 8.5, lineHeight: 1.45 },

  badge: { fontSize: 6, paddingVertical: 1.5, paddingHorizontal: 4, borderRadius: 2, borderWidth: 1 },

  footer: {
    position: "absolute",
    bottom: 24,
    left: 42,
    right: 42,
    borderTopWidth: 1,
    borderTopColor: LINE,
    paddingTop: 6,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  footerText: { fontSize: 6.5, color: MUTED },

  disclaimerBox: { borderWidth: 1, borderColor: "#E4B9B9", backgroundColor: "#FCF4F4", borderRadius: 3, padding: 10, marginTop: 10 },
  mockBox: { borderWidth: 1, borderColor: "#C79A3A", backgroundColor: "#FBF4E4", borderRadius: 3, padding: 8, marginBottom: 12 },
});

// --- formatting -------------------------------------------------------------

const usd = (v: number | null | undefined, dp = 0): string =>
  v === null || v === undefined || !Number.isFinite(v)
    ? "Data unavailable"
    : `$${v.toLocaleString("en-US", { maximumFractionDigits: dp, minimumFractionDigits: dp })}`;

const compact = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "Data unavailable";
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
};

const usdCompact = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "Data unavailable" : `$${compact(v)}`;

const pct = (v: number | null | undefined, dp = 0): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(dp)}%`;

const score = (v: number | null | undefined): string =>
  v === null || v === undefined ? "Insufficient data" : `${v}/100`;

// --- components -------------------------------------------------------------

function Header({ result }: { result: ValuationResult }) {
  return (
    <View fixed>
      <View style={styles.headerRow}>
        <View>
          <Text style={styles.brand}>CATALOGVALUE</Text>
          <Text style={styles.brandSub}>MUSIC CATALOGUE VALUATION REPORT</Text>
        </View>
        <View style={styles.metaRight}>
          <Text style={styles.metaText}>Report ID: {result.id.slice(0, 18)}</Text>
          <Text style={styles.metaText}>Valuation date: {new Date(result.createdAt).toISOString().replace("T", " ").slice(0, 16)} UTC</Text>
          <Text style={styles.metaText}>Currency: {result.headline.currency}</Text>
        </View>
      </View>
      <View style={styles.rule} />
    </View>
  );
}

function Footer() {
  return (
    <View style={styles.footer} fixed>
      <Text style={styles.footerText}>
        Estimate produced by a model. Not an appraisal, investment recommendation, or offer to purchase.
      </Text>
      <Text style={styles.footerText} render={({ pageNumber, totalPages }) => `${pageNumber} / ${totalPages}`} />
    </View>
  );
}

function Kpi({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <View style={styles.kpiCard}>
      <View style={styles.kpiInner}>
        <Text style={styles.kpiLabel}>{label.toUpperCase()}</Text>
        <Text style={styles.kpiValue}>{value}</Text>
        {note ? <Text style={styles.kpiNote}>{note}</Text> : null}
      </View>
    </View>
  );
}

function Row({ cells, widths, header, last }: { cells: string[]; widths: string[]; header?: boolean; last?: boolean }) {
  return (
    <View style={[last ? styles.trLast : styles.tr, header ? styles.headRow : {}]} wrap={false}>
      {cells.map((c, i) => (
        <Text key={i} style={[header ? styles.th : styles.td, { width: widths[i] }]}>
          {c}
        </Text>
      ))}
    </View>
  );
}

function Bullets({ items, positive }: { items: { label: string; detail: string }[]; positive: boolean }) {
  if (items.length === 0) {
    return <Text style={styles.small}>None identified from the available data.</Text>;
  }
  return (
    <View>
      {items.map((item, i) => (
        <View style={styles.bullet} key={i}>
          <Text style={[styles.bulletDot, { color: positive ? POSITIVE : NEGATIVE }]}>{positive ? "+" : "!"}</Text>
          <Text style={styles.bulletText}>
            <Text style={{ fontFamily: "Helvetica-Bold" }}>{item.label}. </Text>
            <Text style={{ color: MUTED }}>{item.detail}</Text>
          </Text>
        </View>
      ))}
    </View>
  );
}

// --- document ---------------------------------------------------------------

export function ValuationPdf({ result }: { result: ValuationResult }) {
  const horizon = result.assumptions.horizonYears;
  const o = result.assumptions.ownership;
  const topTracks = [...result.tracks]
    .filter((t) => t.valueBase !== null)
    .sort((a, b) => (b.valueBase ?? 0) - (a.valueBase ?? 0))
    .slice(0, 20);

  return (
    <Document
      title={`CatalogValue — ${result.artist.name} catalogue valuation`}
      author="CatalogValue"
      subject="Music catalogue valuation report"
      creator="CatalogValue"
    >
      {/* ---------------- Page 1: summary ---------------- */}
      <Page size="A4" style={styles.page}>
        <Header result={result} />

        {result.containsMockData ? (
          <View style={styles.mockBox}>
            <Text style={{ fontSize: 8, fontFamily: "Helvetica-Bold", marginBottom: 2 }}>
              SYNTHETIC DEVELOPMENT DATA
            </Text>
            <Text style={styles.small}>
              This report was generated from mock data for testing purposes. The figures are invented and carry no
              real-world meaning.
            </Text>
          </View>
        ) : null}

        <Text style={styles.artistName}>{result.artist.name}</Text>
        <Text style={styles.artistMeta}>
          {result.artist.externalUrl} · {result.catalogSize} tracks in scope
          {result.excludedTrackCount > 0 ? ` (${result.excludedTrackCount} excluded, no stream data)` : ""} ·
          {" "}
          {result.artist.followers.value !== null ? `${compact(result.artist.followers.value)} followers` : "followers unavailable"}
        </Text>

        <View style={styles.headlineBox}>
          <Text style={styles.headlineLabel}>ESTIMATED CATALOGUE VALUE — OWNER&apos;S ECONOMIC INTEREST</Text>
          <Text style={styles.headlineRange}>
            {usd(result.headline.low)} – {usd(result.headline.high)}
          </Text>
          <Text style={styles.headlineBase}>
            Base estimate {usd(result.headline.base)} · Confidence {result.headline.confidence}% ·{" "}
            {horizon}-year horizon
          </Text>
          <Text style={[styles.small, { marginTop: 6 }]}>
            Gross catalogue value (100% of rights, before the owner&apos;s deal deductions):{" "}
            {usd(result.grossCatalogValue.base)}. Master rights {usd(result.masterRightsValue.base)} · Publishing
            rights {usd(result.publishingRightsValue.base)}.
          </Text>
        </View>

        <Text style={styles.sectionTitle}>KEY METRICS</Text>
        <View style={styles.kpiGrid}>
          <Kpi label="Daily streams" value={compact(result.streams.daily)} note={result.streams.dailyProvenance} />
          <Kpi label="Annual streams" value={compact(result.streams.annual)} note="PROJECTED" />
          <Kpi label="Annual gross revenue" value={usdCompact(result.revenue.annualGross)} note="PROJECTED" />
          <Kpi label="Annual net revenue" value={usdCompact(result.revenue.annualNet)} note="PROJECTED · owner" />
          <Kpi label={`${horizon}-yr net revenue`} value={usdCompact(result.revenue.tenYearNet)} note="PROJECTED" />
          <Kpi label="Momentum" value={score(result.momentum.score)} note={result.momentum.label} />
          <Kpi label="Catalogue quality" value={score(result.quality.score)} note="ESTIMATED" />
          <Kpi label="Diversification" value={score(result.concentration.diversificationScore)} note={`${result.concentration.riskLabel} risk`} />
        </View>

        <Text style={styles.sectionTitle}>WHY THIS CATALOGUE IS VALUABLE</Text>
        <Bullets items={result.drivers.map((d) => ({ label: d.label, detail: d.detail }))} positive />

        <Text style={styles.sectionTitle}>RISK FACTORS</Text>
        <Bullets items={result.risks.map((d) => ({ label: d.label, detail: d.detail }))} positive={false} />

        <Footer />
      </Page>

      {/* ---------------- Page 2: scenarios, concentration ---------------- */}
      <Page size="A4" style={styles.page}>
        <Header result={result} />

        <Text style={styles.sectionTitle}>SCENARIO ANALYSIS</Text>
        <View style={styles.table}>
          <Row
            header
            widths={["16%", "12%", "12%", "15%", "15%", "15%", "15%"]}
            cells={["Scenario", "Rev/stream", "Discount", "Annual net rev.", "DCF value", "Multiple value", "Blended value"]}
          />
          {(["conservative", "base", "optimistic"] as const).map((k, i) => {
            const s = result.scenarios[k];
            return (
              <Row
                key={k}
                last={i === 2}
                widths={["16%", "12%", "12%", "15%", "15%", "15%", "15%"]}
                cells={[
                  k.charAt(0).toUpperCase() + k.slice(1),
                  `$${s.assumptions.revenuePerStream.toFixed(5)}`,
                  pct(s.assumptions.discountRate, 1),
                  usd(s.annualNetRevenue),
                  usd(s.discountedValue),
                  `${usd(s.multipleValue)} (${s.appliedMultiple.toFixed(1)}x)`,
                  usd(s.hybridValue),
                ]}
              />
            );
          })}
        </View>
        <Text style={[styles.small, { marginTop: 6 }]}>
          Blended value combines discounted cash flow, revenue multiple and streaming velocity at weights of{" "}
          {pct(result.scenarios.base.methods[0].weight)} / {pct(result.scenarios.base.methods[1].weight)} /{" "}
          {pct(result.scenarios.base.methods[2].weight)}. Multiples are illustrative modelling assumptions for a
          catalogue of this quality score, not observed transaction comparables.
        </Text>

        <Text style={styles.sectionTitle}>CATALOGUE CONCENTRATION</Text>
        <View style={styles.table}>
          <Row header widths={["50%", "25%", "25%"]} cells={["Metric", "Value", "Basis"]} />
          <Row widths={["50%", "25%", "25%"]} cells={["Top 1 track share of streams", pct(result.concentration.top1Percent, 1), "ESTIMATED"]} />
          <Row widths={["50%", "25%", "25%"]} cells={["Top 5 tracks share of streams", pct(result.concentration.top5Percent, 1), "ESTIMATED"]} />
          <Row widths={["50%", "25%", "25%"]} cells={["Top 10 tracks share of streams", pct(result.concentration.top10Percent, 1), "ESTIMATED"]} />
          <Row
            widths={["50%", "25%", "25%"]}
            cells={[
              "Tracks generating meaningful streams",
              result.concentration.meaningfulTrackCount === null
                ? "Data unavailable"
                : `${result.concentration.meaningfulTrackCount} of ${result.catalogSize} (${pct(result.concentration.meaningfulTrackPercent)})`,
              "ESTIMATED",
            ]}
          />
          <Row
            widths={["50%", "25%", "25%"]}
            cells={[
              "Effective catalogue breadth (1/HHI)",
              result.concentration.effectiveTrackCount === null ? "Data unavailable" : result.concentration.effectiveTrackCount.toFixed(1),
              "ESTIMATED",
            ]}
          />
          <Row
            last
            widths={["50%", "25%", "25%"]}
            cells={["Diversification score", score(result.concentration.diversificationScore), result.concentration.riskLabel + " risk"]}
          />
        </View>

        <Text style={styles.sectionTitle}>PROJECTED REVENUE — BASE CASE</Text>
        <View style={styles.table}>
          <Row header widths={["12%", "22%", "22%", "22%", "22%"]} cells={["Year", "Streams", "Gross revenue", "Net revenue", "Present value"]} />
          {result.scenarios.base.projection.map((p, i, arr) => (
            <Row
              key={p.year}
              last={i === arr.length - 1}
              widths={["12%", "22%", "22%", "22%", "22%"]}
              cells={[p.label, compact(p.streams), usd(p.grossRevenue), usd(p.netRevenue), usd(p.presentValue)]}
            />
          ))}
        </View>

        <Footer />
      </Page>

      {/* ---------------- Page 3: tracks ---------------- */}
      <Page size="A4" style={styles.page}>
        <Header result={result} />
        <Text style={styles.sectionTitle}>TOP TRACKS BY ESTIMATED VALUE</Text>
        <View style={styles.table}>
          <Row
            header
            widths={["25%", "10%", "11%", "12%", "14%", "18%", "10%"]}
            cells={["Track", "Released", "Daily", "Annual", "Annual net rev.", "Estimated value", "Momentum"]}
          />
          {topTracks.map((t, i) => (
            <Row
              key={t.trackId}
              last={i === topTracks.length - 1}
              widths={["25%", "10%", "11%", "12%", "14%", "18%", "10%"]}
              cells={[
                t.name.length > 34 ? `${t.name.slice(0, 33)}…` : t.name,
                t.releaseDate?.slice(0, 7) ?? "—",
                compact(t.dailyStreams),
                compact(t.annualStreams),
                usd(t.annualNetRevenue),
                `${usdCompact(t.valueLow)} – ${usdCompact(t.valueHigh)}`,
                t.momentumScore === null ? "n/a" : String(t.momentumScore),
              ]}
            />
          ))}
        </View>
        {result.tracks.length > topTracks.length ? (
          <Text style={[styles.small, { marginTop: 6 }]}>
            Showing the top {topTracks.length} of {result.tracks.length} tracks by estimated value. The full track
            table is available in the CSV export.
          </Text>
        ) : null}

        <Text style={styles.sectionTitle}>DATA SOURCES AND FRESHNESS</Text>
        <View style={styles.table}>
          <Row header widths={["34%", "16%", "16%", "34%"]} cells={["Source", "Kind", "Basis", "Fetched (UTC)"]} />
          {result.sources.map((s, i, arr) => (
            <Row
              key={s.id}
              last={i === arr.length - 1}
              widths={["34%", "16%", "16%", "34%"]}
              cells={[s.label + (s.isMock ? " (MOCK)" : ""), s.kind, s.provenance, s.fetchedAt.replace("T", " ").slice(0, 19)]}
            />
          ))}
        </View>
        <Text style={[styles.small, { marginTop: 6 }]}>
          The Spotify Web API publishes catalogue metadata and a 0-100 popularity index. It does not publish stream
          counts, monthly listeners, save rates or territory splits. Where those figures appear in this report they
          are either supplied by a separate data source or modelled and marked ESTIMATED.
        </Text>

        <Footer />
      </Page>

      {/* ---------------- Page 4: assumptions + methodology ---------------- */}
      <Page size="A4" style={styles.page}>
        <Header result={result} />

        <Text style={styles.sectionTitle}>ASSUMPTIONS</Text>
        <View style={styles.table}>
          <Row header widths={["55%", "45%"]} cells={["Assumption", "Value"]} />
          <Row widths={["55%", "45%"]} cells={["Revenue per stream (conservative / base / optimistic)", `$${result.scenarios.conservative.assumptions.revenuePerStream.toFixed(5)} / $${result.scenarios.base.assumptions.revenuePerStream.toFixed(5)} / $${result.scenarios.optimistic.assumptions.revenuePerStream.toFixed(5)}`]} />
          <Row widths={["55%", "45%"]} cells={["Discount rate (conservative / base / optimistic)", `${pct(result.scenarios.conservative.assumptions.discountRate, 1)} / ${pct(result.scenarios.base.assumptions.discountRate, 1)} / ${pct(result.scenarios.optimistic.assumptions.discountRate, 1)}`]} />
          <Row widths={["55%", "45%"]} cells={["Projection horizon", `${horizon} years`]} />
          <Row widths={["55%", "45%"]} cells={["Residual value beyond horizon", result.assumptions.includeTerminalValue ? `Included, ${pct(result.assumptions.terminalDeclineRate, 1)} perpetual decline` : "Excluded"]} />
          <Row widths={["55%", "45%"]} cells={["Master / publishing revenue split", `${pct(o.masterRevenueShare, 1)} / ${pct(o.publishingRevenueShare, 1)}`]} />
          <Row widths={["55%", "45%"]} cells={["Master ownership", pct(o.masterOwnership, 1)]} />
          <Row widths={["55%", "45%"]} cells={["Publishing ownership", pct(o.publishingOwnership, 1)]} />
          <Row widths={["55%", "45%"]} cells={["Distribution commission", pct(o.distributionCommission, 1)]} />
          <Row widths={["55%", "45%"]} cells={["Publishing admin fee", pct(o.publishingAdminFee, 1)]} />
          <Row widths={["55%", "45%"]} cells={["Management commission", pct(o.managementCommission, 1)]} />
          <Row last widths={["55%", "45%"]} cells={["Unrecouped advance deducted", usd(o.unrecoupedAdvance)]} />
        </View>

        <Text style={styles.sectionTitle}>METHODOLOGY</Text>
        {result.methodology.map((step) => (
          <View key={step.step} style={{ marginBottom: 8 }} wrap={false}>
            <Text style={{ fontSize: 8.5, fontFamily: "Helvetica-Bold" }}>
              {step.step}. {step.title}
            </Text>
            <Text style={[styles.small, { fontFamily: "Helvetica-Oblique", marginTop: 1 }]}>{step.formula}</Text>
            <Text style={[styles.small, { marginTop: 2 }]}>
              {step.inputs.map((inp) => `${inp.label}: ${inp.value}`).join("  ·  ")}
            </Text>
            <Text style={{ fontSize: 8, marginTop: 2 }}>
              → {step.output.label}: <Text style={{ fontFamily: "Helvetica-Bold" }}>{step.output.value}</Text>
            </Text>
            {step.note ? <Text style={[styles.small, { marginTop: 2 }]}>{step.note}</Text> : null}
          </View>
        ))}

        {result.warnings.length > 0 ? (
          <>
            <Text style={styles.sectionTitle}>WARNINGS</Text>
            {result.warnings.map((w, i) => (
              <Text key={i} style={[styles.small, { marginBottom: 3 }]}>
                • {w}
              </Text>
            ))}
          </>
        ) : null}

        <View style={styles.disclaimerBox}>
          <Text style={{ fontSize: 8, fontFamily: "Helvetica-Bold", marginBottom: 4 }}>IMPORTANT — DISCLAIMER</Text>
          <Text style={styles.small}>{DISCLAIMER_TEXT}</Text>
        </View>

        <Footer />
      </Page>
    </Document>
  );
}

export async function renderValuationPdf(result: ValuationResult): Promise<Buffer> {
  return renderToBuffer(<ValuationPdf result={result} />);
}

export function pdfFilename(result: ValuationResult): string {
  const slug =
    result.artist.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "catalogue";
  return `catalogvalue-${slug}-${result.createdAt.slice(0, 10)}.pdf`;
}

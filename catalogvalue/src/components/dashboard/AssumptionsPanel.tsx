"use client";

import { useState } from "react";
import { RotateCcw, Upload } from "lucide-react";
import { Button, Callout, Card, Field, inputClass } from "@/components/ui/primitives";
import { cx, percent, usd } from "@/lib/format";
import type { ScenarioName, ValuationAssumptions } from "@/lib/valuation/types";

/**
 * Everything the user can change about the valuation lives here. Values are
 * held as strings while editing so a half-typed "0." does not get coerced to 0
 * and silently rewrite the field under the user's cursor; they are parsed and
 * clamped only on apply.
 */

export interface AssumptionDraft {
  ownership: Record<string, string>;
  scenarios: Record<ScenarioName, Record<string, string>>;
  otherDsp: Record<string, string>;
  horizonYears: string;
  includeTerminalValue: boolean;
  terminalDeclineRate: string;
  hybridWeights: Record<string, string>;
}

const OWNERSHIP_FIELDS: { key: string; label: string; hint: string; suffix: "%" | "$"; }[] = [
  { key: "masterOwnership", label: "Master ownership", hint: "The share of the recording rights you own. Do not assume 100% — a label deal, a co-writer split or a prior sale all reduce this.", suffix: "%" },
  { key: "publishingOwnership", label: "Publishing ownership", hint: "The share of the composition rights you own or control.", suffix: "%" },
  { key: "distributionCommission", label: "Distribution / label commission", hint: "Taken off master revenue before it reaches you.", suffix: "%" },
  { key: "publishingAdminFee", label: "Publishing admin fee", hint: "Taken off publishing revenue by your publisher or admin.", suffix: "%" },
  { key: "managementCommission", label: "Management commission", hint: "Applied after distribution and admin fees by default.", suffix: "%" },
  { key: "masterRevenueShare", label: "Master share of per-stream revenue", hint: "How the all-in per-stream figure splits between recording and composition. The publishing share is set to the remainder automatically.", suffix: "%" },
  { key: "unrecoupedAdvance", label: "Unrecouped advance / prior sale", hint: "Deducted from your economic interest, floored at zero.", suffix: "$" },
];

const SCENARIO_FIELDS: { key: string; label: string; kind: "money5" | "pct" | "num" }[] = [
  { key: "revenuePerStream", label: "Revenue per stream", kind: "money5" },
  { key: "discountRate", label: "Discount rate", kind: "pct" },
  { key: "decayExponent", label: "Decay exponent β", kind: "num" },
  { key: "decayTimescale", label: "Timescale τ (yrs)", kind: "num" },
  { key: "evergreenFloor", label: "Evergreen floor", kind: "pct" },
  { key: "maxGrowthOverlay", label: "Max growth overlay", kind: "pct" },
  { key: "spikeNormalisation", label: "Spike normalisation", kind: "pct" },
  { key: "multipleAdjustment", label: "Multiple adjustment", kind: "num" },
];

const DSP_FIELDS: { key: string; label: string }[] = [
  { key: "appleMusic", label: "Apple Music" },
  { key: "youtube", label: "YouTube" },
  { key: "amazonMusic", label: "Amazon Music" },
  { key: "deezer", label: "Deezer" },
  { key: "tidal", label: "Tidal" },
  { key: "tiktok", label: "TikTok" },
  { key: "otherDsps", label: "Other DSPs" },
  { key: "publishing", label: "Publishing (PRO, sync, mechanical)" },
];

export function assumptionsToDraft(a: ValuationAssumptions): AssumptionDraft {
  const pct = (v: number) => String(Number((v * 100).toFixed(4)));
  return {
    ownership: {
      masterOwnership: pct(a.ownership.masterOwnership),
      publishingOwnership: pct(a.ownership.publishingOwnership),
      distributionCommission: pct(a.ownership.distributionCommission),
      publishingAdminFee: pct(a.ownership.publishingAdminFee),
      managementCommission: pct(a.ownership.managementCommission),
      masterRevenueShare: pct(a.ownership.masterRevenueShare),
      unrecoupedAdvance: String(a.ownership.unrecoupedAdvance),
    },
    scenarios: {
      conservative: scenarioToDraft(a, "conservative"),
      base: scenarioToDraft(a, "base"),
      optimistic: scenarioToDraft(a, "optimistic"),
    },
    otherDsp: Object.fromEntries(
      DSP_FIELDS.map((f) => [f.key, String((a.otherDsp as unknown as Record<string, number | null>)[f.key] ?? "")]),
    ),
    horizonYears: String(a.horizonYears),
    includeTerminalValue: a.includeTerminalValue,
    terminalDeclineRate: String(Number((a.terminalDeclineRate * 100).toFixed(2))),
    hybridWeights: {
      dcf: String(a.hybridWeights.dcf),
      multiple: String(a.hybridWeights.multiple),
      velocity: String(a.hybridWeights.velocity),
    },
  };
}

function scenarioToDraft(a: ValuationAssumptions, name: ScenarioName): Record<string, string> {
  const s = a.scenarios[name];
  return {
    revenuePerStream: s.revenuePerStream.toFixed(5),
    discountRate: String(Number((s.discountRate * 100).toFixed(2))),
    decayExponent: String(s.decayExponent),
    decayTimescale: String(s.decayTimescale),
    evergreenFloor: String(Number((s.evergreenFloor * 100).toFixed(2))),
    maxGrowthOverlay: String(Number((s.maxGrowthOverlay * 100).toFixed(2))),
    spikeNormalisation: String(Number((s.spikeNormalisation * 100).toFixed(2))),
    multipleAdjustment: String(s.multipleAdjustment),
  };
}

const num = (v: string, fallback: number): number => {
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const fromPct = (v: string, fallback: number): number => num(v, fallback * 100) / 100;

/** Turn the draft into the partial-assumptions payload the API expects. */
export function draftToPayload(draft: AssumptionDraft, base: ValuationAssumptions): Record<string, unknown> {
  const masterShare = Math.min(1, Math.max(0, fromPct(draft.ownership.masterRevenueShare, base.ownership.masterRevenueShare)));

  const scenario = (name: ScenarioName) => {
    const d = draft.scenarios[name];
    const b = base.scenarios[name];
    return {
      revenuePerStream: num(d.revenuePerStream, b.revenuePerStream),
      discountRate: fromPct(d.discountRate, b.discountRate),
      decayExponent: num(d.decayExponent, b.decayExponent),
      decayTimescale: num(d.decayTimescale, b.decayTimescale),
      evergreenFloor: fromPct(d.evergreenFloor, b.evergreenFloor),
      maxGrowthOverlay: fromPct(d.maxGrowthOverlay, b.maxGrowthOverlay),
      spikeNormalisation: fromPct(d.spikeNormalisation, b.spikeNormalisation),
      multipleAdjustment: num(d.multipleAdjustment, b.multipleAdjustment),
    };
  };

  const otherDsp: Record<string, number | null> = {};
  for (const f of DSP_FIELDS) {
    const raw = draft.otherDsp[f.key]?.trim();
    otherDsp[f.key] = raw ? Math.max(0, num(raw, 0)) : null;
  }

  return {
    ownership: {
      masterRevenueShare: masterShare,
      // Kept complementary so the two can never drift out of sync and double
      // count (or lose) part of the per-stream revenue.
      publishingRevenueShare: 1 - masterShare,
      masterOwnership: fromPct(draft.ownership.masterOwnership, base.ownership.masterOwnership),
      publishingOwnership: fromPct(draft.ownership.publishingOwnership, base.ownership.publishingOwnership),
      distributionCommission: fromPct(draft.ownership.distributionCommission, base.ownership.distributionCommission),
      publishingAdminFee: fromPct(draft.ownership.publishingAdminFee, base.ownership.publishingAdminFee),
      managementCommission: fromPct(draft.ownership.managementCommission, base.ownership.managementCommission),
      managementAppliesToNet: base.ownership.managementAppliesToNet,
      unrecoupedAdvance: Math.max(0, num(draft.ownership.unrecoupedAdvance, 0)),
    },
    scenarios: {
      conservative: scenario("conservative"),
      base: scenario("base"),
      optimistic: scenario("optimistic"),
    },
    otherDsp,
    horizonYears: Math.round(Math.min(30, Math.max(1, num(draft.horizonYears, base.horizonYears)))),
    includeTerminalValue: draft.includeTerminalValue,
    terminalDeclineRate: Math.min(0, fromPct(draft.terminalDeclineRate, base.terminalDeclineRate)),
    hybridWeights: {
      dcf: Math.max(0, num(draft.hybridWeights.dcf, base.hybridWeights.dcf)),
      multiple: Math.max(0, num(draft.hybridWeights.multiple, base.hybridWeights.multiple)),
      velocity: Math.max(0, num(draft.hybridWeights.velocity, base.hybridWeights.velocity)),
    },
  };
}

// ---------------------------------------------------------------------------

type Tab = "ownership" | "scenarios" | "platforms" | "model" | "data";

export function AssumptionsPanel({
  draft,
  setDraft,
  onApply,
  onReset,
  applying,
  dirty,
  csvName,
  onCsvSelected,
  onCsvCleared,
  csvError,
}: {
  draft: AssumptionDraft;
  setDraft: (d: AssumptionDraft) => void;
  onApply: () => void;
  onReset: () => void;
  applying: boolean;
  dirty: boolean;
  csvName: string | null;
  onCsvSelected: (file: File) => void;
  onCsvCleared: () => void;
  csvError: string | null;
}) {
  const [tab, setTab] = useState<Tab>("ownership");

  const setOwnership = (key: string, value: string) =>
    setDraft({ ...draft, ownership: { ...draft.ownership, [key]: value } });
  const setScenario = (name: ScenarioName, key: string, value: string) =>
    setDraft({ ...draft, scenarios: { ...draft.scenarios, [name]: { ...draft.scenarios[name], [key]: value } } });
  const setDsp = (key: string, value: string) => setDraft({ ...draft, otherDsp: { ...draft.otherDsp, [key]: value } });

  const tabs: { key: Tab; label: string }[] = [
    { key: "ownership", label: "Ownership & deal" },
    { key: "scenarios", label: "Scenarios" },
    { key: "platforms", label: "Other platforms" },
    { key: "model", label: "Model" },
    { key: "data", label: "Your data" },
  ];

  return (
    <Card padded={false}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] p-4">
        <div>
          <h3 className="text-sm font-semibold">Assumptions</h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Every number driving the valuation is editable. Change what you know and re-run.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onReset} disabled={applying || !dirty}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Discard changes
          </Button>
          <Button size="sm" variant="primary" onClick={onApply} loading={applying} disabled={!dirty && !applying}>
            {dirty ? "Re-run valuation" : "Up to date"}
          </Button>
        </div>
      </div>

      <div className="scroll-x flex gap-1 border-b border-[var(--border)] px-3 py-2">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            aria-current={tab === t.key}
            className={cx(
              "shrink-0 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-xs transition-colors",
              tab === t.key ? "bg-[var(--surface-3)] font-medium" : "text-[var(--text-muted)] hover:text-[var(--text)]",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="p-4">
        {tab === "ownership" ? (
          <div className="space-y-4">
            <Callout tone="info">
              CatalogValue never assumes you own everything. Gross catalogue value and your net economic interest are
              reported separately, and the difference between them is exactly what you enter here.
            </Callout>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {OWNERSHIP_FIELDS.map((f) => (
                <Field key={f.key} label={f.label} hint={f.hint} htmlFor={`own-${f.key}`}>
                  <div className="relative">
                    {f.suffix === "$" ? (
                      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs text-[var(--text-subtle)]">
                        $
                      </span>
                    ) : null}
                    <input
                      id={`own-${f.key}`}
                      type="number"
                      inputMode="decimal"
                      step={f.suffix === "%" ? "0.5" : "100"}
                      min="0"
                      max={f.suffix === "%" ? "100" : undefined}
                      value={draft.ownership[f.key] ?? ""}
                      onChange={(e) => setOwnership(f.key, e.target.value)}
                      className={cx(inputClass, "tnum", f.suffix === "$" ? "pl-6 pr-3" : "pr-7")}
                    />
                    {f.suffix === "%" ? (
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[var(--text-subtle)]">
                        %
                      </span>
                    ) : null}
                  </div>
                </Field>
              ))}
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
              Publishing share of per-stream revenue is set automatically to{" "}
              {percent(1 - (Number(draft.ownership.masterRevenueShare) || 0) / 100, 1)} so the two always sum to 100%.
            </p>
          </div>
        ) : null}

        {tab === "scenarios" ? (
          <div className="scroll-x">
            <table className="w-full min-w-[620px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-[var(--border)]">
                  <th scope="col" className="py-2 text-left text-[11px] font-medium text-[var(--text-muted)]">
                    Parameter
                  </th>
                  {(["conservative", "base", "optimistic"] as ScenarioName[]).map((s) => (
                    <th key={s} scope="col" className="py-2 text-right text-[11px] font-medium capitalize text-[var(--text-muted)]">
                      {s}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {SCENARIO_FIELDS.map((f) => (
                  <tr key={f.key} className="border-b border-[var(--border)]">
                    <th scope="row" className="py-2 pr-3 text-left text-xs font-normal">
                      {f.label}
                      {f.kind === "pct" ? <span className="text-[var(--text-subtle)]"> (%)</span> : null}
                    </th>
                    {(["conservative", "base", "optimistic"] as ScenarioName[]).map((s) => (
                      <td key={s} className="py-1.5 pl-2">
                        <input
                          type="number"
                          inputMode="decimal"
                          step={f.kind === "money5" ? "0.0001" : f.kind === "pct" ? "0.5" : "0.05"}
                          min="0"
                          aria-label={`${f.label}, ${s}`}
                          value={draft.scenarios[s][f.key] ?? ""}
                          onChange={(e) => setScenario(s, f.key, e.target.value)}
                          className={cx(inputClass, "tnum py-1.5 text-right text-xs")}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-3 text-[11px] leading-relaxed text-[var(--text-muted)]">
              Revenue per stream is a rights-holder assumption, not a Spotify rate card. Spotify pays a pro-rata share
              of a revenue pool, so realised rates vary by territory, subscription mix and the contracts between you,
              your distributor and your label.
            </p>
          </div>
        ) : null}

        {tab === "platforms" ? (
          <div className="space-y-4">
            <Callout tone="info" title="Optional — multi-platform valuation">
              Enter your <strong>monthly</strong> revenue from each platform, in USD. CatalogValue will show the
              Spotify-only valuation and the total-digital valuation side by side, clearly labelled. Leave blank
              anything you do not know — a blank field is treated as unknown, not as zero.
            </Callout>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {DSP_FIELDS.map((f) => (
                <Field key={f.key} label={f.label} htmlFor={`dsp-${f.key}`}>
                  <div className="relative">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs text-[var(--text-subtle)]">
                      $
                    </span>
                    <input
                      id={`dsp-${f.key}`}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="10"
                      placeholder="—"
                      value={draft.otherDsp[f.key] ?? ""}
                      onChange={(e) => setDsp(f.key, e.target.value)}
                      className={cx(inputClass, "tnum pl-6")}
                    />
                  </div>
                </Field>
              ))}
            </div>
          </div>
        ) : null}

        {tab === "model" ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Projection horizon (years)" htmlFor="horizon">
              <input
                id="horizon"
                type="number"
                min="1"
                max="30"
                step="1"
                value={draft.horizonYears}
                onChange={(e) => setDraft({ ...draft, horizonYears: e.target.value })}
                className={cx(inputClass, "tnum")}
              />
            </Field>
            <Field
              label="Residual value beyond horizon"
              hint="A declining perpetuity applied after the final projected year. Off by default, which is the more conservative choice."
            >
              <label className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.includeTerminalValue}
                  onChange={(e) => setDraft({ ...draft, includeTerminalValue: e.target.checked })}
                  className="h-4 w-4"
                />
                Include residual value
              </label>
            </Field>
            <Field label="Perpetual decline rate (%)" hint="Used only when residual value is included. Must be negative.">
              <input
                type="number"
                max="0"
                step="1"
                value={draft.terminalDeclineRate}
                onChange={(e) => setDraft({ ...draft, terminalDeclineRate: e.target.value })}
                disabled={!draft.includeTerminalValue}
                className={cx(inputClass, "tnum disabled:opacity-50")}
              />
            </Field>

            <div className="sm:col-span-2 lg:col-span-3">
              <p className="eyebrow mb-2">Hybrid method weights</p>
              <div className="grid gap-3 sm:grid-cols-3">
                {(["dcf", "multiple", "velocity"] as const).map((k) => (
                  <Field key={k} label={k === "dcf" ? "Discounted cash flow" : k === "multiple" ? "Revenue multiple" : "Streaming velocity"} htmlFor={`w-${k}`}>
                    <input
                      id={`w-${k}`}
                      type="number"
                      min="0"
                      max="1"
                      step="0.05"
                      value={draft.hybridWeights[k]}
                      onChange={(e) => setDraft({ ...draft, hybridWeights: { ...draft.hybridWeights, [k]: e.target.value } })}
                      className={cx(inputClass, "tnum")}
                    />
                  </Field>
                ))}
              </div>
              <p className="mt-2 text-[11px] text-[var(--text-muted)]">Weights are normalised, so they do not need to sum to 1.</p>
            </div>
          </div>
        ) : null}

        {tab === "data" ? (
          <div className="space-y-4">
            <Callout tone="positive" title="Upload real stream data">
              Export your streaming data from Spotify for Artists (or your distributor) and upload the CSV here. Every
              track it covers switches from <strong>ESTIMATED</strong> to <strong>ACTUAL</strong>, momentum becomes
              measurable, and the confidence ceiling rises from 45% to 86%. Your file is used for this valuation and
              is not stored.
            </Callout>

            <div>
              <label
                htmlFor="csv-upload"
                className="flex cursor-pointer flex-col items-center justify-center rounded-[var(--radius-sm)] border border-dashed border-[var(--border-strong)] px-6 py-8 text-center transition-colors hover:border-[var(--accent)]"
              >
                <Upload className="h-5 w-5 text-[var(--text-subtle)]" aria-hidden="true" />
                <span className="mt-2 text-sm font-medium">{csvName ?? "Choose a CSV file"}</span>
                <span className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Needs a streams column, plus a track name or ISRC column. A date column adds daily history.
                </span>
                <input
                  id="csv-upload"
                  type="file"
                  accept=".csv,text/csv"
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) onCsvSelected(file);
                    e.target.value = "";
                  }}
                />
              </label>
              {csvName ? (
                <button type="button" onClick={onCsvCleared} className="mt-2 text-xs text-[var(--accent)] underline underline-offset-2">
                  Remove {csvName}
                </button>
              ) : null}
              {csvError ? <p className="mt-2 text-xs text-[var(--negative)]">{csvError}</p> : null}
            </div>

            <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] p-3">
              <p className="eyebrow mb-2">Accepted column names</p>
              <dl className="grid gap-1 text-[11px] sm:grid-cols-2">
                <div>
                  <dt className="inline font-medium">Track: </dt>
                  <dd className="mono inline text-[var(--text-muted)]">track, track name, song, title</dd>
                </div>
                <div>
                  <dt className="inline font-medium">ISRC: </dt>
                  <dd className="mono inline text-[var(--text-muted)]">isrc</dd>
                </div>
                <div>
                  <dt className="inline font-medium">Date: </dt>
                  <dd className="mono inline text-[var(--text-muted)]">date, day (ISO YYYY-MM-DD)</dd>
                </div>
                <div>
                  <dt className="inline font-medium">Streams: </dt>
                  <dd className="mono inline text-[var(--text-muted)]">streams, plays, quantity</dd>
                </div>
              </dl>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** Compact read-only summary of the ownership waterfall, shown on the dashboard. */
export function OwnershipSummary({ assumptions, annualGross }: { assumptions: ValuationAssumptions; annualGross: number | null }) {
  const o = assumptions.ownership;
  if (annualGross === null) return null;

  const masterGross = annualGross * o.masterRevenueShare;
  const pubGross = annualGross * o.publishingRevenueShare;
  const masterNet = masterGross * (1 - o.distributionCommission) * o.masterOwnership;
  const pubNet = pubGross * (1 - o.publishingAdminFee) * o.publishingOwnership;
  const preMgmt = masterNet + pubNet;
  const mgmt = preMgmt * o.managementCommission;
  const net = preMgmt - mgmt;

  const rows: { label: string; value: number; muted?: boolean; strong?: boolean }[] = [
    { label: "Gross Spotify revenue (annual)", value: annualGross, strong: true },
    { label: `Master side (${percent(o.masterRevenueShare)})`, value: masterGross, muted: true },
    { label: `less distribution (${percent(o.distributionCommission)}) and your ${percent(o.masterOwnership)} ownership`, value: masterNet, muted: true },
    { label: `Publishing side (${percent(o.publishingRevenueShare)})`, value: pubGross, muted: true },
    { label: `less admin (${percent(o.publishingAdminFee)}) and your ${percent(o.publishingOwnership)} ownership`, value: pubNet, muted: true },
    { label: `less management (${percent(o.managementCommission)})`, value: -mgmt, muted: true },
    { label: "Your net annual revenue", value: net, strong: true },
  ];

  return (
    <div>
      <p className="eyebrow mb-2">Ownership waterfall — annual</p>
      <dl className="space-y-1.5">
        {rows.map((r, i) => (
          <div
            key={i}
            className={cx(
              "flex items-baseline justify-between gap-3 text-xs",
              r.strong && "border-t border-[var(--border)] pt-1.5 font-semibold",
            )}
          >
            <dt className={cx(r.muted && "pl-3 text-[var(--text-muted)]")}>{r.label}</dt>
            <dd className="tnum shrink-0">{usd(r.value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button, Callout, Card, CardHeader, Chip, Field, Skeleton, inputClass } from "@/components/ui/primitives";
import { cx, dateTime } from "@/lib/format";
import type { EngineConfig } from "@/lib/valuation/config";
import type { ScenarioName } from "@/lib/valuation/types";

interface AdminPayload {
  config: EngineConfig;
  defaults: EngineConfig;
  providers: {
    catalog: string;
    streaming: string;
    social: string;
    spotifyConfigured: boolean;
    spotifyMarket: string;
    streamingApiKeyConfigured: boolean;
    socialApiKeyConfigured: boolean;
  };
  storage: { kind: string; durable: boolean };
}

interface StatsPayload {
  stats: {
    totalValuations: number;
    valuationsLast7Days: number;
    valuationsLast30Days: number;
    totalUsers: number;
    usersLast30Days: number;
    topArtists: { artistName: string; spotifyArtistId: string; count: number }[];
    eventsByDay: { day: string; count: number }[];
  };
  users: { id: string; email: string; name: string | null; role: "user" | "admin"; createdAt: string; lastLoginAt: string | null }[];
}

type Tab = "assumptions" | "scoring" | "model" | "providers" | "usage" | "users";

export default function AdminPage() {
  const [data, setData] = useState<AdminPayload | null>(null);
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const [config, setConfig] = useState<EngineConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<Tab>("assumptions");

  const load = useCallback(async () => {
    try {
      const [cfgRes, statsRes] = await Promise.all([fetch("/api/admin/config"), fetch("/api/admin/stats")]);
      const cfg = await cfgRes.json();
      if (!cfgRes.ok) throw new Error(cfg.error ?? "Administrator access required.");
      const st = await statsRes.json();
      setData(cfg);
      setConfig(cfg.config);
      if (statsRes.ok) setStats(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Administrator access required.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!config) return;
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not save configuration.");
      setConfig(body.config);
      setMessage("Configuration saved. New valuations will use these defaults immediately.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not save configuration.");
    } finally {
      setSaving(false);
    }
  };

  const changeRole = async (userId: string, role: "user" | "admin") => {
    const res = await fetch("/api/admin/stats", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, role }),
    });
    if (res.ok) void load();
    else {
      const body = await res.json().catch(() => ({}));
      setMessage(body.error ?? "Could not change that user's role.");
    }
  };

  if (error) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <Callout tone="negative" title="Access denied">
          {error}
        </Callout>
        <Link href="/login" className="mt-4 inline-block text-xs text-[var(--accent)] underline underline-offset-2">
          Sign in with an administrator account
        </Link>
      </div>
    );
  }

  if (!data || !config) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const setScenario = (name: ScenarioName, key: string, value: number) =>
    setConfig({
      ...config,
      scenarios: { ...config.scenarios, [name]: { ...config.scenarios[name], [key]: value } },
    });

  const tabs: { key: Tab; label: string }[] = [
    { key: "assumptions", label: "Valuation assumptions" },
    { key: "scoring", label: "Scoring weights" },
    { key: "model", label: "Model thresholds" },
    { key: "providers", label: "Data providers" },
    { key: "usage", label: "Usage" },
    { key: "users", label: "Users" },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Administration</h1>
          <p className="mt-1 text-sm text-[var(--text-muted)]">
            Engine defaults, provider configuration and usage. Nothing in the valuation engine is hard-coded — these
            values feed every new valuation.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => setConfig(data.defaults)} variant="ghost" size="sm">
            Restore code defaults
          </Button>
          <Button onClick={save} variant="primary" loading={saving}>
            Save configuration
          </Button>
        </div>
      </div>

      {!data.storage.durable ? (
        <Callout tone="warning" title="Development storage in use">
          <code className="mono">DATABASE_URL</code> is not set, so the application is running on the JSON-file
          development store. Data is not durable and concurrent instances will conflict. Set a PostgreSQL connection
          string and run <code className="mono">npm run db:migrate</code> before using this in production.
        </Callout>
      ) : null}

      {message ? <Callout tone="info">{message}</Callout> : null}

      <div className="scroll-x flex gap-1 border-b border-[var(--border)] pb-2">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            aria-current={tab === t.key}
            className={cx(
              "shrink-0 rounded-[var(--radius-sm)] px-3 py-1.5 text-xs transition-colors",
              tab === t.key ? "bg-[var(--surface-3)] font-medium" : "text-[var(--text-muted)] hover:text-[var(--text)]",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "assumptions" ? (
        <div className="space-y-4">
          <Card padded={false}>
            <div className="p-4">
              <h2 className="text-sm font-semibold">Scenario defaults</h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                Percentages are entered as decimals (0.12 = 12%). Revenue per stream is in USD.
              </p>
            </div>
            <div className="scroll-x">
              <table className="w-full min-w-[620px] border-collapse text-sm">
                <thead>
                  <tr className="border-y border-[var(--border)] bg-[var(--surface-2)]">
                    <th scope="col" className="px-4 py-2 text-left text-[11px] font-medium text-[var(--text-muted)]">
                      Parameter
                    </th>
                    {(["conservative", "base", "optimistic"] as ScenarioName[]).map((s) => (
                      <th key={s} scope="col" className="px-4 py-2 text-right text-[11px] font-medium capitalize text-[var(--text-muted)]">
                        {s}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ["revenuePerStream", "Revenue per stream ($)", 0.0001],
                      ["discountRate", "Discount rate", 0.005],
                      ["decayExponent", "Decay exponent β", 0.05],
                      ["decayTimescale", "Timescale τ (years)", 0.05],
                      ["evergreenFloor", "Evergreen floor", 0.01],
                      ["maxGrowthOverlay", "Max growth overlay", 0.05],
                      ["spikeNormalisation", "Spike normalisation", 0.05],
                      ["multipleAdjustment", "Multiple adjustment", 0.05],
                    ] as [keyof EngineConfig["scenarios"]["base"], string, number][]
                  ).map(([key, label, step]) => (
                    <tr key={key} className="border-b border-[var(--border)]">
                      <th scope="row" className="px-4 py-2 text-left text-xs font-normal">
                        {label}
                      </th>
                      {(["conservative", "base", "optimistic"] as ScenarioName[]).map((s) => (
                        <td key={s} className="px-2 py-1.5">
                          <input
                            type="number"
                            step={step}
                            min="0"
                            aria-label={`${label}, ${s}`}
                            value={config.scenarios[s][key]}
                            onChange={(e) => setScenario(s, key, Number(e.target.value))}
                            className={cx(inputClass, "tnum py-1.5 text-right text-xs")}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Catalogue multiple bands"
              subtitle="Illustrative multiples of annualised net revenue, selected by the quality score. Not transaction comparables."
            />
            <div className="space-y-2">
              {config.multipleBands.map((band, i) => (
                <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Field label="Min quality">
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={band.minQuality}
                      onChange={(e) => updateBand(config, setConfig, i, { minQuality: Number(e.target.value) })}
                      className={cx(inputClass, "tnum")}
                    />
                  </Field>
                  <Field label="Low multiple (×)">
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={band.low}
                      onChange={(e) => updateBand(config, setConfig, i, { low: Number(e.target.value) })}
                      className={cx(inputClass, "tnum")}
                    />
                  </Field>
                  <Field label="High multiple (×)">
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={band.high}
                      onChange={(e) => updateBand(config, setConfig, i, { high: Number(e.target.value) })}
                      className={cx(inputClass, "tnum")}
                    />
                  </Field>
                  <Field label="Label">
                    <input
                      type="text"
                      value={band.label}
                      onChange={(e) => updateBand(config, setConfig, i, { label: e.target.value })}
                      className={inputClass}
                    />
                  </Field>
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader title="Default ownership assumptions" subtitle="Starting values shown to every user; each user can override them per valuation." />
            <div className="grid gap-3 sm:grid-cols-3">
              {(
                [
                  ["masterRevenueShare", "Master share of per-stream revenue"],
                  ["publishingRevenueShare", "Publishing share of per-stream revenue"],
                  ["masterOwnership", "Default master ownership"],
                  ["publishingOwnership", "Default publishing ownership"],
                  ["distributionCommission", "Default distribution commission"],
                  ["publishingAdminFee", "Default publishing admin fee"],
                  ["managementCommission", "Default management commission"],
                ] as [keyof EngineConfig["ownership"], string][]
              ).map(([key, label]) => (
                <Field key={key} label={label} hint="Entered as a decimal: 0.15 = 15%.">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="1"
                    value={config.ownership[key] as number}
                    onChange={(e) =>
                      setConfig({ ...config, ownership: { ...config.ownership, [key]: Number(e.target.value) } })
                    }
                    className={cx(inputClass, "tnum")}
                  />
                </Field>
              ))}
            </div>
          </Card>
        </div>
      ) : null}

      {tab === "scoring" ? (
        <Card>
          <CardHeader
            title="Catalogue quality weights"
            subtitle="Relative weights of each quality sub-score. They are normalised, so they do not need to sum to 1."
          />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(Object.keys(config.qualityWeights) as (keyof EngineConfig["qualityWeights"])[]).map((key) => (
              <Field key={key} label={humanise(key)}>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="1"
                  value={config.qualityWeights[key]}
                  onChange={(e) =>
                    setConfig({ ...config, qualityWeights: { ...config.qualityWeights, [key]: Number(e.target.value) } })
                  }
                  className={cx(inputClass, "tnum")}
                />
              </Field>
            ))}
          </div>

          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <p className="eyebrow mb-2">Hybrid method weights</p>
            <div className="grid gap-3 sm:grid-cols-3">
              {(["dcf", "multiple", "velocity"] as const).map((key) => (
                <Field key={key} label={humanise(key)}>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    max="1"
                    value={config.hybridWeights[key]}
                    onChange={(e) =>
                      setConfig({ ...config, hybridWeights: { ...config.hybridWeights, [key]: Number(e.target.value) } })
                    }
                    className={cx(inputClass, "tnum")}
                  />
                </Field>
              ))}
            </div>
          </div>
        </Card>
      ) : null}

      {tab === "model" ? (
        <div className="space-y-4">
          <Card>
            <CardHeader title="Engine thresholds" subtitle="Flag detection, confidence ceilings and horizon settings." />
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {(Object.keys(config.thresholds) as (keyof EngineConfig["thresholds"])[]).map((key) => (
                <Field key={key} label={humanise(key)}>
                  <input
                    type="number"
                    step={key.includes("Cap") || key.includes("Retention") ? 0.01 : 1}
                    min="0"
                    value={config.thresholds[key]}
                    onChange={(e) =>
                      setConfig({ ...config, thresholds: { ...config.thresholds, [key]: Number(e.target.value) } })
                    }
                    className={cx(inputClass, "tnum")}
                  />
                </Field>
              ))}
              <Field label="Projection horizon (years)">
                <input
                  type="number"
                  min="1"
                  max="30"
                  value={config.horizonYears}
                  onChange={(e) => setConfig({ ...config, horizonYears: Number(e.target.value) })}
                  className={cx(inputClass, "tnum")}
                />
              </Field>
              <Field label="Terminal decline rate" hint="Negative decimal, e.g. -0.10 for a 10% annual decline.">
                <input
                  type="number"
                  step="0.01"
                  max="0"
                  value={config.terminalDeclineRate}
                  onChange={(e) => setConfig({ ...config, terminalDeclineRate: Number(e.target.value) })}
                  className={cx(inputClass, "tnum")}
                />
              </Field>
              <Field label="Include residual value by default">
                <label className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    checked={config.includeTerminalValue}
                    onChange={(e) => setConfig({ ...config, includeTerminalValue: e.target.checked })}
                    className="h-4 w-4"
                  />
                  Enabled
                </label>
              </Field>
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Popularity → streams model"
              subtitle="Calibration of the estimator used when no real stream data is available. Everything it produces is badged ESTIMATED."
            />
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(Object.keys(config.popularityModel) as (keyof EngineConfig["popularityModel"])[]).map((key) => (
                <Field key={key} label={humanise(key)}>
                  <input
                    type="number"
                    step="0.001"
                    value={config.popularityModel[key]}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        popularityModel: { ...config.popularityModel, [key]: Number(e.target.value) },
                      })
                    }
                    className={cx(inputClass, "tnum")}
                  />
                </Field>
              ))}
            </div>
          </Card>
        </div>
      ) : null}

      {tab === "providers" ? (
        <Card>
          <CardHeader
            title="Data providers"
            subtitle="Configured through environment variables so credentials never live in the database or reach the browser."
          />
          <dl className="space-y-2.5">
            <ProviderRow label="Catalogue provider" value={data.providers.catalog} note="CATALOG_DATA_PROVIDER" />
            <ProviderRow label="Streaming history provider" value={data.providers.streaming} note="STREAMING_HISTORY_PROVIDER" />
            <ProviderRow label="Social data provider" value={data.providers.social} note="SOCIAL_DATA_PROVIDER" />
            <ProviderRow
              label="Spotify credentials"
              value={data.providers.spotifyConfigured ? "Configured" : "Not configured"}
              ok={data.providers.spotifyConfigured}
              note="SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET"
            />
            <ProviderRow label="Spotify market" value={data.providers.spotifyMarket} note="SPOTIFY_MARKET" />
            <ProviderRow
              label="Streaming provider API key"
              value={data.providers.streamingApiKeyConfigured ? "Configured" : "Not configured"}
              ok={data.providers.streamingApiKeyConfigured}
              note="STREAMING_HISTORY_API_KEY"
            />
            <ProviderRow label="Storage" value={`${data.storage.kind}${data.storage.durable ? "" : " (not durable)"}`} ok={data.storage.durable} note="DATABASE_URL" />
          </dl>
          <Callout tone="info">
            Secret values are never returned by the API — only whether each one is present. To add a licensed
            streaming-data vendor, implement <code className="mono">StreamingHistoryProvider</code> under{" "}
            <code className="mono">src/lib/providers/streaming/</code>, register it in{" "}
            <code className="mono">resolveStreamingProvider()</code>, and point{" "}
            <code className="mono">STREAMING_HISTORY_PROVIDER</code> at it.
          </Callout>
        </Card>
      ) : null}

      {tab === "usage" && stats ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {[
              ["Total valuations", stats.stats.totalValuations],
              ["Last 7 days", stats.stats.valuationsLast7Days],
              ["Last 30 days", stats.stats.valuationsLast30Days],
              ["Total users", stats.stats.totalUsers],
              ["New users (30d)", stats.stats.usersLast30Days],
            ].map(([label, value]) => (
              <div key={label as string} className="card p-3.5">
                <p className="eyebrow">{label as string}</p>
                <p className="tnum mt-1.5 text-2xl font-semibold">{value as number}</p>
              </div>
            ))}
          </div>

          <Card>
            <CardHeader title="Valuations per day" subtitle="Last 30 days." />
            {stats.stats.eventsByDay.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No valuations recorded yet.</p>
            ) : (
              <div className="h-52">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={stats.stats.eventsByDay} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="2 4" vertical={false} />
                    <XAxis dataKey="day" tick={{ fontSize: 10, fill: "var(--axis)" }} tickLine={false} axisLine={false} minTickGap={24} />
                    <YAxis tick={{ fontSize: 10, fill: "var(--axis)" }} tickLine={false} axisLine={false} width={30} allowDecimals={false} />
                    <Tooltip contentStyle={{ fontSize: 11 }} />
                    <Bar dataKey="count" fill="var(--series-1)" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </Card>

          <Card>
            <CardHeader title="Most-valued catalogues" />
            {stats.stats.topArtists.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No data yet.</p>
            ) : (
              <ol className="space-y-1.5">
                {stats.stats.topArtists.map((a) => (
                  <li key={a.spotifyArtistId} className="flex items-baseline justify-between gap-3 text-xs">
                    <span>{a.artistName}</span>
                    <span className="tnum font-medium">{a.count}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>
      ) : null}

      {tab === "users" && stats ? (
        <Card padded={false}>
          <div className="p-4">
            <h2 className="text-sm font-semibold">User accounts</h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">{stats.users.length} account(s).</p>
          </div>
          <div className="scroll-x">
            <table className="w-full min-w-[620px] border-collapse text-sm">
              <thead>
                <tr className="border-y border-[var(--border)] bg-[var(--surface-2)]">
                  {["Email", "Name", "Role", "Created", "Last login", ""].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2 text-left text-[11px] font-medium text-[var(--text-muted)]">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {stats.users.map((u) => (
                  <tr key={u.id} className="border-b border-[var(--border)]">
                    <td className="px-4 py-2 text-xs">{u.email}</td>
                    <td className="px-4 py-2 text-xs text-[var(--text-muted)]">{u.name ?? "—"}</td>
                    <td className="px-4 py-2 text-xs">
                      <Chip tone={u.role === "admin" ? "accent" : "neutral"}>{u.role}</Chip>
                    </td>
                    <td className="px-4 py-2 text-xs text-[var(--text-muted)]">{dateTime(u.createdAt)}</td>
                    <td className="px-4 py-2 text-xs text-[var(--text-muted)]">
                      {u.lastLoginAt ? dateTime(u.lastLoginAt) : "Never"}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <Button size="sm" variant="ghost" onClick={() => changeRole(u.id, u.role === "admin" ? "user" : "admin")}>
                        {u.role === "admin" ? "Revoke admin" : "Make admin"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
    </div>
  );
}

function updateBand(
  config: EngineConfig,
  setConfig: (c: EngineConfig) => void,
  index: number,
  patch: Partial<EngineConfig["multipleBands"][number]>,
) {
  const bands = config.multipleBands.map((b, i) => (i === index ? { ...b, ...patch } : b));
  setConfig({ ...config, multipleBands: bands });
}

function ProviderRow({ label, value, note, ok }: { label: string; value: string; note: string; ok?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-2">
      <div>
        <dt className="text-xs font-medium">{label}</dt>
        <dd className="mono text-[10px] text-[var(--text-subtle)]">{note}</dd>
      </div>
      <Chip tone={ok === undefined ? "neutral" : ok ? "positive" : "warning"}>{value}</Chip>
    </div>
  );
}

function humanise(key: string): string {
  const spaced = key.replace(/([A-Z])/g, " $1").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

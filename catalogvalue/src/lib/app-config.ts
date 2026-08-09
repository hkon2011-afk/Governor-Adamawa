/**
 * Runtime engine configuration = code defaults ⊕ admin overrides from the DB.
 *
 * Cached briefly so a burst of valuations does not hammer the config table,
 * and invalidated immediately when an admin saves.
 */

import { getRepository } from "@/lib/db";
import { DEFAULT_ENGINE_CONFIG, resolveEngineConfig, type EngineConfig } from "@/lib/valuation/config";

export const ENGINE_CONFIG_KEY = "engine_config";
const TTL_MS = 30_000;

let cache: { value: EngineConfig; at: number } | null = null;

export async function getEngineConfig(): Promise<EngineConfig> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.value;

  try {
    const repo = await getRepository();
    const stored = await repo.getConfig<Partial<EngineConfig>>(ENGINE_CONFIG_KEY);
    const value = resolveEngineConfig(stored ?? undefined);
    cache = { value, at: now };
    return value;
  } catch (err) {
    // A config-store outage must not take the valuation engine down; fall back
    // to the code defaults and carry on.
    console.error("[CatalogValue] Failed to load engine config, using defaults:", err);
    return structuredClone(DEFAULT_ENGINE_CONFIG);
  }
}

export async function saveEngineConfig(value: unknown, userId: string | null): Promise<EngineConfig> {
  const resolved = resolveEngineConfig(value);
  const repo = await getRepository();
  await repo.setConfig(ENGINE_CONFIG_KEY, resolved, userId);
  cache = { value: resolved, at: Date.now() };
  return resolved;
}

export function invalidateEngineConfigCache(): void {
  cache = null;
}

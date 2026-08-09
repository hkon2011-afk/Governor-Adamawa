import { NextResponse } from "next/server";
import { assertSameOrigin, errorResponse, HttpError, requireAdmin } from "@/lib/auth/guard";
import { getEngineConfig, saveEngineConfig } from "@/lib/app-config";
import { DEFAULT_ENGINE_CONFIG, engineConfigSchema } from "@/lib/valuation/config";
import { getRepository } from "@/lib/db";
import { readProviderEnv } from "@/lib/providers/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireAdmin();
    const [config, repo] = await Promise.all([getEngineConfig(), getRepository()]);
    const env = readProviderEnv();

    return NextResponse.json({
      config,
      defaults: DEFAULT_ENGINE_CONFIG,
      // Never return secrets — only whether each one is present.
      providers: {
        catalog: env.catalogProvider,
        streaming: env.streamingProvider,
        social: env.socialProvider,
        spotifyConfigured: Boolean(env.spotifyClientId && env.spotifyClientSecret),
        spotifyMarket: env.spotifyMarket,
        streamingApiKeyConfigured: Boolean(env.streamingApiKey),
        socialApiKeyConfigured: Boolean(env.socialApiKey),
      },
      storage: { kind: repo.kind, durable: repo.durable },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireAdmin();

    const body = await request.json().catch(() => null);
    const parsed = engineConfigSchema.safeParse((body as { config?: unknown })?.config);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new HttpError(`Invalid configuration: ${first.path.join(".")} — ${first.message}`, 400, "invalid_config");
    }

    const saved = await saveEngineConfig(parsed.data, session.userId);
    const repo = await getRepository();
    await repo.recordEvent("admin.config.updated", session.userId, null);

    return NextResponse.json({ config: saved });
  } catch (err) {
    return errorResponse(err);
  }
}

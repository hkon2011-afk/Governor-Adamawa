import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { assertSameOrigin, clientIp, enforceRateLimit, errorResponse, HttpError } from "@/lib/auth/guard";
import { getEngineConfig } from "@/lib/app-config";
import { executeValuation, resolveValuationInput, valuationRequestSchema } from "@/lib/api/valuation-request";
import { getRepository } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await getSession();

    const limit = Number(process.env.RATE_LIMIT_VALUATIONS_PER_HOUR ?? 60);
    await enforceRateLimit(`valuation:${session?.userId ?? clientIp(request)}`, limit);

    const json = await request.json().catch(() => null);
    const parsed = valuationRequestSchema.safeParse(json);
    if (!parsed.success) {
      throw new HttpError(parsed.error.issues[0]?.message ?? "Invalid request.", 400, "invalid_request");
    }

    const config = await getEngineConfig();
    const input = resolveValuationInput(parsed.data, config);
    const result = await executeValuation(input, config);

    // Fire-and-forget telemetry; never let it fail the request.
    void (async () => {
      try {
        const repo = await getRepository();
        await repo.recordEvent("valuation.run", session?.userId ?? null, input.artistId, {
          catalogSize: result.catalogSize,
          usedCsv: input.csvRows.length > 0,
          mock: result.containsMockData,
        });
      } catch {
        /* telemetry is best-effort */
      }
    })();

    return NextResponse.json({ result });
  } catch (err) {
    return errorResponse(err);
  }
}

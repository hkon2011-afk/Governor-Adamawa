import { z } from "zod";
import { assertSameOrigin, clientIp, enforceRateLimit, errorResponse, HttpError } from "@/lib/auth/guard";
import { pdfFilename, renderValuationPdf } from "@/lib/export/pdf-report";
import type { ValuationResult } from "@/lib/valuation/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// PDF rendering is CPU-bound; give it room on platforms that allow it.
export const maxDuration = 60;

const schema = z.object({ result: z.record(z.unknown()) });

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await enforceRateLimit(`pdf:${clientIp(request)}`, 60);

    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Invalid report payload.", 400, "invalid_request");

    const result = body.data.result as unknown as ValuationResult;
    if (!result?.artist?.name || !result?.headline || !Array.isArray(result.tracks)) {
      throw new HttpError("Invalid report payload.", 400, "invalid_request");
    }

    const buffer = await renderValuationPdf(result);
    return new Response(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${pdfFilename(result)}"`,
        "Content-Length": String(buffer.byteLength),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

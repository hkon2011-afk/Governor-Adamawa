import { z } from "zod";
import { assertSameOrigin, errorResponse, HttpError } from "@/lib/auth/guard";
import { csvFilename, valuationToCsv } from "@/lib/export/csv";
import type { ValuationResult } from "@/lib/valuation/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ result: z.record(z.unknown()) });

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new HttpError("Invalid report payload.", 400, "invalid_request");

    const result = body.data.result as unknown as ValuationResult;
    if (!result?.artist?.name || !Array.isArray(result.tracks)) {
      throw new HttpError("Invalid report payload.", 400, "invalid_request");
    }

    const csv = valuationToCsv(result);
    // BOM so Excel opens UTF-8 track titles correctly.
    return new Response(`﻿${csv}`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${csvFilename(result)}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Request contract for POST /api/valuation, and the orchestration that turns it
 * into a ValuationResult. Shared by the API route and the export routes so a
 * re-run always uses identical logic.
 */

import { z } from "zod";
import { buildCatalogSnapshot } from "@/lib/providers/registry";
import { parseStreamingCsv, type CsvRow } from "@/lib/providers/streaming/CsvStreamingProvider";
import { runValuation } from "@/lib/valuation/engine";
import { defaultAssumptions, deepMerge, assumptionsSchema, type EngineConfig } from "@/lib/valuation/config";
import type { ValuationAssumptions, ValuationResult } from "@/lib/valuation/types";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import { HttpError } from "@/lib/auth/guard";

/**
 * Assumption overrides are accepted as a deep partial: the client sends only
 * what the user changed, and it is merged onto the resolved defaults before
 * validation. That keeps the payload small and means a new assumption field
 * never breaks older clients.
 */
export const valuationRequestSchema = z.object({
  artistUrl: z
    .string()
    .min(1, "Enter a Spotify artist profile URL.")
    .max(500, "That URL is too long to be a Spotify artist link."),
  assumptions: z.record(z.unknown()).optional(),
  /** Raw CSV text from a Spotify for Artists export. */
  csv: z.string().max(8_000_000).optional(),
  maxTracks: z.number().int().min(1).max(300).optional(),
});

export type ValuationRequest = z.infer<typeof valuationRequestSchema>;

export interface ResolvedValuationInput {
  artistId: string;
  assumptions: ValuationAssumptions;
  csvRows: CsvRow[];
  csvWarnings: string[];
  maxTracks: number;
}

export function resolveValuationInput(body: ValuationRequest, config: EngineConfig): ResolvedValuationInput {
  const parsedRef = parseSpotifyArtistUrl(body.artistUrl);
  if (!parsedRef.ok || !parsedRef.artistId) {
    throw new HttpError(parsedRef.error ?? "Invalid Spotify artist URL.", 400, "invalid_artist_url");
  }

  const merged = deepMerge(defaultAssumptions(config) as unknown as Record<string, unknown>, body.assumptions ?? {});
  const validated = assumptionsSchema.safeParse(merged);
  if (!validated.success) {
    const first = validated.error.issues[0];
    throw new HttpError(
      `Invalid assumption: ${first.path.join(".")} — ${first.message}`,
      400,
      "invalid_assumptions",
    );
  }

  let csvRows: CsvRow[] = [];
  const csvWarnings: string[] = [];
  if (body.csv && body.csv.trim().length > 0) {
    const parsed = parseStreamingCsv(body.csv);
    csvRows = parsed.rows;
    csvWarnings.push(...parsed.errors);
  }

  return {
    artistId: parsedRef.artistId,
    assumptions: validated.data as ValuationAssumptions,
    csvRows,
    csvWarnings,
    maxTracks: body.maxTracks ?? 200,
  };
}

export async function executeValuation(
  input: ResolvedValuationInput,
  config: EngineConfig,
): Promise<ValuationResult> {
  const snapshot = await buildCatalogSnapshot({
    artistId: input.artistId,
    csvRows: input.csvRows.length > 0 ? input.csvRows : undefined,
    maxTracks: input.maxTracks,
    popularityModel: config.popularityModel,
  });

  if (snapshot.tracks.length === 0) {
    throw new HttpError(
      "No tracks were found for that artist. If the profile is brand new or the catalogue is not distributed to Spotify, there is nothing to value yet.",
      422,
      "empty_catalog",
    );
  }

  const result = runValuation({ snapshot, assumptions: input.assumptions, config });
  if (input.csvWarnings.length > 0) result.warnings.push(...input.csvWarnings);
  return result;
}

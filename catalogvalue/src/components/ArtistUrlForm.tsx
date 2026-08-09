"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowRight, Search } from "lucide-react";
import { parseSpotifyArtistUrl } from "@/lib/spotify-url";
import { Button } from "@/components/ui/primitives";

const DEMOS = [
  { id: "1MockGrowing0000000000", label: "Growing catalogue" },
  { id: "2MockStable00000000000", label: "Stable catalogue" },
  { id: "3MockDeclining00000000", label: "Declining catalogue" },
  { id: "4MockOneHit00000000000", label: "One-hit concentration" },
  { id: "5MockSparse00000000000", label: "Sparse data" },
];

export function ArtistUrlForm({ showDemos = true, autoFocus = false }: { showDemos?: boolean; autoFocus?: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseSpotifyArtistUrl(value);
    if (!parsed.ok || !parsed.artistId) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setPending(true);
    router.push(`/valuation?artist=${encodeURIComponent(parsed.artistId)}`);
  };

  return (
    <div>
      <form onSubmit={submit} noValidate>
        <label htmlFor="artist-url" className="eyebrow mb-2 block">
          Enter Spotify artist profile URL
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]"
              aria-hidden="true"
            />
            <input
              id="artist-url"
              name="artistUrl"
              type="text"
              inputMode="url"
              autoComplete="off"
              autoFocus={autoFocus}
              spellCheck={false}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (error) setError(null);
              }}
              placeholder="https://open.spotify.com/artist/XXXXXXXXXXXXXXXXXXXXXX"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "artist-url-error" : "artist-url-hint"}
              className="w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] py-3.5 pl-10 pr-3 text-sm outline-none transition-colors placeholder:text-[var(--text-subtle)] focus:border-[var(--accent)]"
            />
          </div>
          <Button type="submit" variant="primary" size="lg" loading={pending} className="sm:w-auto">
            Value my catalogue
            {!pending ? <ArrowRight className="h-4 w-4" aria-hidden="true" /> : null}
          </Button>
        </div>
      </form>

      {error ? (
        <p id="artist-url-error" role="alert" className="mt-2 text-xs text-[var(--negative)]">
          {error}
        </p>
      ) : (
        <p id="artist-url-hint" className="mt-2 text-xs text-[var(--text-muted)]">
          Also accepts a bare artist ID or a <span className="mono">spotify:artist:…</span> URI.
        </p>
      )}

      {showDemos ? (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium text-[var(--text-subtle)]">Try a sample catalogue:</span>
          {DEMOS.map((demo) => (
            <button
              key={demo.id}
              type="button"
              onClick={() => router.push(`/valuation?artist=${demo.id}`)}
              className="rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text)]"
            >
              {demo.label}
            </button>
          ))}
          <span className="text-[11px] text-[var(--text-subtle)]">— synthetic data, clearly labelled</span>
        </div>
      ) : null}
    </div>
  );
}

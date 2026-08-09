"use client";

import React from "react";
import { cx } from "@/lib/format";
import type { Provenance } from "@/lib/valuation/types";

// --- Card -------------------------------------------------------------------

export function Card({
  children,
  className,
  padded = true,
}: {
  children: React.ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return <div className={cx("card", padded && "p-4 sm:p-5", className)}>{children}</div>;
}

export function CardHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
        {subtitle ? <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

// --- Button -----------------------------------------------------------------

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  loading?: boolean;
};

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonProps) {
  const base =
    "inline-flex items-center justify-center gap-2 rounded-[var(--radius-sm)] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55";
  const sizes = {
    sm: "px-2.5 py-1.5 text-xs",
    md: "px-3.5 py-2 text-sm",
    lg: "px-5 py-3 text-base",
  }[size];
  const variants = {
    primary: "bg-[var(--accent)] text-[var(--accent-text)] hover:bg-[var(--accent-hover)]",
    secondary: "border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-2)]",
    ghost: "hover:bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)]",
    danger: "border border-[var(--negative)] text-[var(--negative)] hover:bg-[var(--negative-soft)]",
  }[variant];

  return (
    <button className={cx(base, sizes, variants, className)} disabled={disabled || loading} {...rest}>
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cx("h-3.5 w-3.5 animate-spin", className)} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// --- Badges -----------------------------------------------------------------

/**
 * ACTUAL / ESTIMATED / PROJECTED badge. This is the single most important
 * affordance in the product: it tells the user, at a glance, which numbers are
 * observed and which are the model talking.
 */
export function ProvenanceBadge({ provenance, className }: { provenance: Provenance; className?: string }) {
  const config: Record<Provenance, { label: string; style: string; title: string }> = {
    ACTUAL: {
      label: "ACTUAL",
      style: "border-[var(--positive)] text-[var(--positive)] bg-[var(--positive-soft)]",
      title: "Reported directly by a data source.",
    },
    ESTIMATED: {
      label: "ESTIMATED",
      style: "border-[var(--warning)] text-[var(--warning)] bg-[var(--warning-soft)]",
      title: "Modelled from other data. Not an observed figure.",
    },
    PROJECTED: {
      label: "PROJECTED",
      style: "border-[var(--info)] text-[var(--info)] bg-[var(--info-soft)]",
      title: "A forward-looking projection produced by the valuation model.",
    },
    USER_PROVIDED: {
      label: "YOUR INPUT",
      style: "border-[var(--accent)] text-[var(--accent)] bg-[var(--accent-soft)]",
      title: "Supplied by you in the assumptions panel.",
    },
    UNAVAILABLE: {
      label: "NO DATA",
      style: "border-[var(--border-strong)] text-[var(--text-subtle)] bg-[var(--surface-2)]",
      title: "This metric could not be obtained from any connected source.",
    },
  };
  const c = config[provenance];
  return (
    <span
      title={c.title}
      className={cx(
        "inline-flex shrink-0 items-center rounded-[3px] border px-1.5 py-0.5 text-[9px] font-semibold tracking-wider",
        c.style,
        className,
      )}
    >
      {c.label}
    </span>
  );
}

export function Chip({
  children,
  tone = "neutral",
  className,
  title,
}: {
  children: React.ReactNode;
  tone?: "neutral" | "positive" | "negative" | "warning" | "info" | "accent";
  className?: string;
  title?: string;
}) {
  const tones = {
    neutral: "border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)]",
    positive: "border-[var(--positive)] bg-[var(--positive-soft)] text-[var(--positive)]",
    negative: "border-[var(--negative)] bg-[var(--negative-soft)] text-[var(--negative)]",
    warning: "border-[var(--warning)] bg-[var(--warning-soft)] text-[var(--warning)]",
    info: "border-[var(--info)] bg-[var(--info-soft)] text-[var(--info)]",
    accent: "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]",
  }[tone];
  return (
    <span
      title={title}
      className={cx("inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium", tones, className)}
    >
      {children}
    </span>
  );
}

// --- Info tooltip -----------------------------------------------------------

export function InfoHint({ text, className }: { text: string; className?: string }) {
  return (
    <span
      tabIndex={0}
      title={text}
      aria-label={text}
      className={cx(
        "inline-flex h-3.5 w-3.5 shrink-0 cursor-help items-center justify-center rounded-full border border-[var(--border-strong)] text-[9px] font-semibold text-[var(--text-subtle)]",
        className,
      )}
    >
      ?
    </span>
  );
}

// --- Field ------------------------------------------------------------------

export function Field({
  label,
  hint,
  children,
  htmlFor,
  error,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  htmlFor?: string;
  error?: string | null;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)]">
        {label}
        {hint ? <InfoHint text={hint} /> : null}
      </label>
      {children}
      {error ? <p className="mt-1 text-xs text-[var(--negative)]">{error}</p> : null}
    </div>
  );
}

export const inputClass =
  "w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none transition-colors placeholder:text-[var(--text-subtle)] focus:border-[var(--accent)]";

// --- Meter ------------------------------------------------------------------

/** Horizontal 0-100 score meter. Renders an explicit empty state for nulls. */
export function ScoreMeter({
  value,
  label,
  className,
}: {
  value: number | null;
  label?: string;
  className?: string;
}) {
  if (value === null) {
    return (
      <div className={cx("text-xs text-[var(--text-subtle)]", className)}>Insufficient data to score</div>
    );
  }
  const tone = value >= 70 ? "var(--positive)" : value >= 45 ? "var(--warning)" : "var(--negative)";
  return (
    <div className={className}>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-3)]">
        <div
          className="h-full rounded-full transition-[width]"
          style={{ width: `${Math.min(100, Math.max(0, value))}%`, background: tone }}
          role="meter"
          aria-valuenow={value}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={label ?? "Score"}
        />
      </div>
    </div>
  );
}

// --- Skeleton ---------------------------------------------------------------

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("shimmer rounded-[var(--radius-sm)]", className)} />;
}

// --- Empty / error states ---------------------------------------------------

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-6 py-12 text-center">
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function Callout({
  tone = "info",
  title,
  children,
}: {
  tone?: "info" | "warning" | "negative" | "positive";
  title?: string;
  children: React.ReactNode;
}) {
  const tones = {
    info: "border-[var(--info)] bg-[var(--info-soft)]",
    warning: "border-[var(--warning)] bg-[var(--warning-soft)]",
    negative: "border-[var(--negative)] bg-[var(--negative-soft)]",
    positive: "border-[var(--positive)] bg-[var(--positive-soft)]",
  }[tone];
  return (
    <div className={cx("rounded-[var(--radius-sm)] border px-3.5 py-3 text-xs leading-relaxed", tones)}>
      {title ? <p className="mb-1 font-semibold">{title}</p> : null}
      <div className="text-[var(--text)]">{children}</div>
    </div>
  );
}

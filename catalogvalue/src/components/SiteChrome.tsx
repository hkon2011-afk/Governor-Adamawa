"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ChevronDown, LogOut, Menu, X } from "lucide-react";
import { ThemeToggle } from "./ThemeToggle";
import { cx } from "@/lib/format";

interface SessionUser {
  userId: string;
  email: string;
  role: "user" | "admin";
}

const NAV = [
  { href: "/", label: "Value a catalogue" },
  { href: "/reports", label: "Saved reports" },
  { href: "/compare", label: "Compare" },
  { href: "/methodology", label: "Methodology" },
];

export function SiteHeader() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<SessionUser | null>(null);
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => {
        if (active) setUser(d.user ?? null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [pathname]);

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null);
    setMenuOpen(false);
    router.push("/");
    router.refresh();
  };

  const links = user?.role === "admin" ? [...NAV, { href: "/admin", label: "Admin" }] : NAV;

  return (
    <header className="no-print sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--surface)]/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-[1400px] items-center justify-between gap-4 px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2" aria-label="CatalogValue home">
            <Logo />
            <span className="text-[15px] font-semibold tracking-tight">CatalogValue</span>
          </Link>
          <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
            {links.map((item) => {
              const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cx(
                    "rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[13px] transition-colors",
                    active
                      ? "bg-[var(--surface-2)] font-medium text-[var(--text)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text)]",
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <ThemeToggle />
          {user ? (
            <div className="relative hidden md:block">
              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] px-2.5 py-1.5 text-[13px] hover:bg-[var(--surface-2)]"
                aria-expanded={menuOpen}
                aria-haspopup="menu"
              >
                <span className="max-w-[160px] truncate">{user.email}</span>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              {menuOpen ? (
                <div
                  role="menu"
                  className="absolute right-0 mt-1 w-48 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-lg)]"
                >
                  <Link
                    href="/reports"
                    role="menuitem"
                    onClick={() => setMenuOpen(false)}
                    className="block rounded-[4px] px-2.5 py-1.5 text-[13px] hover:bg-[var(--surface-2)]"
                  >
                    Saved reports
                  </Link>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={logout}
                    className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left text-[13px] hover:bg-[var(--surface-2)]"
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                    Sign out
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="hidden items-center gap-2 md:flex">
              <Link
                href="/login"
                className="rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[13px] text-[var(--text-muted)] hover:text-[var(--text)]"
              >
                Sign in
              </Link>
              <Link
                href="/register"
                className="rounded-[var(--radius-sm)] bg-[var(--accent)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-hover)]"
              >
                Create account
              </Link>
            </div>
          )}

          <button
            type="button"
            className="rounded-[var(--radius-sm)] border border-[var(--border)] p-1.5 md:hidden"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label="Toggle navigation"
          >
            {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {open ? (
        <div className="border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 md:hidden">
          <nav className="flex flex-col gap-1" aria-label="Mobile">
            {links.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setOpen(false)}
                className="rounded-[var(--radius-sm)] px-2.5 py-2 text-sm hover:bg-[var(--surface-2)]"
              >
                {item.label}
              </Link>
            ))}
            <div className="my-1 h-px bg-[var(--border)]" />
            {user ? (
              <button
                type="button"
                onClick={logout}
                className="rounded-[var(--radius-sm)] px-2.5 py-2 text-left text-sm hover:bg-[var(--surface-2)]"
              >
                Sign out ({user.email})
              </button>
            ) : (
              <>
                <Link href="/login" onClick={() => setOpen(false)} className="rounded-[var(--radius-sm)] px-2.5 py-2 text-sm hover:bg-[var(--surface-2)]">
                  Sign in
                </Link>
                <Link href="/register" onClick={() => setOpen(false)} className="rounded-[var(--radius-sm)] px-2.5 py-2 text-sm hover:bg-[var(--surface-2)]">
                  Create account
                </Link>
              </>
            )}
          </nav>
        </div>
      ) : null}
    </header>
  );
}

function Logo() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="5" fill="var(--accent)" />
      <path d="M6 16.5V11M10 16.5V7.5M14 16.5V13M18 16.5V9" stroke="var(--accent-text)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function SiteFooter() {
  return (
    <footer className="no-print mt-16 border-t border-[var(--border)] bg-[var(--surface)]">
      <div className="mx-auto max-w-[1400px] px-4 py-8 sm:px-6">
        <div className="flex flex-col gap-6 md:flex-row md:items-start md:justify-between">
          <div className="max-w-xl">
            <div className="flex items-center gap-2">
              <Logo />
              <span className="text-sm font-semibold">CatalogValue</span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-muted)]">
              Catalogue valuation analytics for artists, managers, labels, publishers and investors. Estimates are
              produced by a transparent model whose assumptions you control.
            </p>
          </div>
          <nav className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-[var(--text-muted)]" aria-label="Footer">
            <Link href="/methodology" className="hover:text-[var(--text)]">
              Methodology
            </Link>
            <Link href="/methodology#data" className="hover:text-[var(--text)]">
              Data sources
            </Link>
            <Link href="/methodology#disclaimer" className="hover:text-[var(--text)]">
              Disclaimer
            </Link>
          </nav>
        </div>
        <p className="mt-6 border-t border-[var(--border)] pt-5 text-[11px] leading-relaxed text-[var(--text-subtle)]">
          CatalogValue produces estimates, not appraisals. Nothing here is a guaranteed market value, an investment
          recommendation, or an offer to purchase a catalogue. Spotify does not pay a universal fixed amount per
          stream. Not affiliated with, endorsed by, or sponsored by Spotify AB.
        </p>
      </div>
    </footer>
  );
}

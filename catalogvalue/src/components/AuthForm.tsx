"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button, Callout, Card, Field, inputClass } from "@/components/ui/primitives";

export function AuthForm({ mode }: { mode: "login" | "register" }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "register" ? { email, password, name } : { email, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Something went wrong.");
      router.push("/reports");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setPending(false);
    }
  };

  const isRegister = mode === "register";

  return (
    <div className="mx-auto max-w-md py-10">
      <h1 className="text-2xl font-semibold tracking-tight">{isRegister ? "Create your account" : "Sign in"}</h1>
      <p className="mt-2 text-sm text-[var(--text-muted)]">
        {isRegister
          ? "Save valuation reports, track how a catalogue's value changes over time, and compare artists."
          : "Access your saved reports and valuation history."}
      </p>

      <Card className="mt-6">
        <form onSubmit={submit} className="space-y-4" noValidate>
          {isRegister ? (
            <Field label="Name (optional)" htmlFor="name">
              <input
                id="name"
                type="text"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className={inputClass}
              />
            </Field>
          ) : null}

          <Field label="Email address" htmlFor="email">
            <input
              id="email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
            />
          </Field>

          <Field
            label="Password"
            htmlFor="password"
            hint={isRegister ? "At least 10 characters. A long passphrase beats a short complex one." : undefined}
          >
            <input
              id="password"
              type="password"
              required
              autoComplete={isRegister ? "new-password" : "current-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass}
            />
          </Field>

          {error ? <Callout tone="negative">{error}</Callout> : null}

          <Button type="submit" variant="primary" size="lg" loading={pending} className="w-full">
            {isRegister ? "Create account" : "Sign in"}
          </Button>
        </form>
      </Card>

      <p className="mt-4 text-center text-xs text-[var(--text-muted)]">
        {isRegister ? (
          <>
            Already have an account?{" "}
            <Link href="/login" className="text-[var(--accent)] underline underline-offset-2">
              Sign in
            </Link>
          </>
        ) : (
          <>
            No account yet?{" "}
            <Link href="/register" className="text-[var(--accent)] underline underline-offset-2">
              Create one
            </Link>
          </>
        )}
      </p>
      <p className="mt-6 text-center text-[11px] leading-relaxed text-[var(--text-subtle)]">
        You can value a catalogue without an account. Signing in only adds saving, sharing and history.
      </p>
    </div>
  );
}

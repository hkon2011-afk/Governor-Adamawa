import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getRepository } from "@/lib/db";
import { SharedReportView } from "./SharedReportView";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Shared reports are readable by anyone with the link, so keep them out of
// search indexes.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  title: "Shared valuation report",
};

export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(token)) notFound();

  const repo = await getRepository();
  const share = await repo.getShare(token);
  if (!share) notFound();

  const record = await repo.getValuation(share.valuationId);
  if (!record) notFound();

  await repo.recordShareView(token);

  return <SharedReportView result={record.result} expiresAt={share.expiresAt} />;
}

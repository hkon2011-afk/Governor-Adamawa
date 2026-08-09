import { Suspense } from "react";
import type { Metadata } from "next";
import { ValuationClient } from "./ValuationClient";
import { Skeleton } from "@/components/ui/primitives";

export const metadata: Metadata = {
  title: "Catalogue valuation",
  robots: { index: false, follow: false },
};

export default function ValuationPage() {
  return (
    <Suspense fallback={<LoadingState />}>
      <ValuationClient />
    </Suspense>
  );
}

function LoadingState() {
  return (
    <div className="space-y-5">
      <Skeleton className="h-10 w-72" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        {Array.from({ length: 7 }).map((_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}

"use client";

import { DataProvider } from "@/lib/data";

// events / assignments / work_entries load only on the pages that use them
// (Home, Events, Standings — no longer in the nav, still reachable by URL).
export default function Layout({ children }: { children: React.ReactNode }) {
  return <DataProvider fallback={<p className="pt-16 text-center text-muted">Loading…</p>}>{children}</DataProvider>;
}

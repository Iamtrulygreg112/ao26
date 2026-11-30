"use client";

import { useReadMeter } from "@/lib/readMeter";

/** Owner-only: what this session has read from Firestore (estimate, see lib/readMeter). */
export default function ReadMeterLine() {
  const { total, byCollection } = useReadMeter();
  const parts = Object.entries(byCollection)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  return (
    <p className="mt-8 text-center text-[11px] tabular-nums text-muted" data-testid="read-meter">
      reads this session: {total}
      {parts && ` (${parts})`}
    </p>
  );
}

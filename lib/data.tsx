"use client";

import { createContext, useContext, useMemo } from "react";
import { collection, type QuerySnapshot, type DocumentData } from "firebase/firestore";
import { db } from "./firebase";
import { useLive, type Start } from "./live";
import { meteredQuery } from "./readMeter";
import { computeStandings } from "./standings";
import type { AssignmentDoc, AssignmentRow, EventDoc, EventRow, Standing, WorkEntryDoc, WorkEntryRow } from "./types";

export type Data = {
  events: EventRow[];
  assignments: AssignmentRow[];
  workEntries: WorkEntryRow[];
  standings: Standing[];
  loaded: boolean;
};

const DataContext = createContext<Data | null>(null);

function rows<T>(snap: QuerySnapshot<DocumentData>): Array<T & { id: string }> {
  return snap.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
}

function whole<T>(name: string): Start<Array<T & { id: string }>> {
  return (set, fail) => meteredQuery(name, collection(db, name), (s) => set(rows<T>(s)), (e) => fail(e.message));
}

/**
 * Subscribes to the whole dataset (a few hundred docs at most) so every page
 * updates live for everyone. Renders `fallback` until all three collections
 * have delivered their first snapshot.
 */
export function DataProvider({ children, fallback }: { children: React.ReactNode; fallback: React.ReactNode }) {
  // One listener each for the whole page load (shared store: Strict Mode and
  // remounts never re-subscribe).
  const ev = useLive("events", whole<EventDoc>("events"), { keepAlive: true });
  const as = useLive("assignments", whole<AssignmentDoc>("assignments"), { keepAlive: true });
  const we = useLive("work_entries", whole<WorkEntryDoc>("work_entries"), { keepAlive: true });
  const events: EventRow[] | undefined = ev.value;
  const assignments: AssignmentRow[] | undefined = as.value;
  const workEntries: WorkEntryRow[] | undefined = we.value;
  const error = ev.error ?? as.error ?? we.error;

  const loaded = events !== undefined && assignments !== undefined && workEntries !== undefined;

  const value = useMemo<Data>(() => {
    const e = events ?? [];
    const a = assignments ?? [];
    const w = workEntries ?? [];
    return { events: e, assignments: a, workEntries: w, standings: computeStandings(e, a, w), loaded };
  }, [events, assignments, workEntries, loaded]);

  if (!loaded) {
    return (
      <>
        {fallback}
        {error && <p className="mt-4 text-center text-sm text-danger">{error}</p>}
      </>
    );
  }

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData(): Data {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error("useData() must be used inside <DataProvider/>");
  return ctx;
}

"use client";

// Session read meter. Every Firestore read the app makes goes through these
// wrappers, so the owner can see what a session actually cost (footer) and a
// regression shows up as a number, not a bill.
//
// Counting (an estimate of what Firestore bills):
//   listener  — each snapshot adds docChanges().length; the first snapshot is
//               every doc in the result. An empty first result counts 1 (the
//               minimum Firestore charges per query).
//   getDocs   — docs returned (min 1); getDoc — 1.
// Cache-served snapshots are counted too, so the meter errs high, never low.

import { useSyncExternalStore } from "react";
import {
  getDoc,
  getDocs,
  onSnapshot,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type FirestoreError,
  type Query,
  type QuerySnapshot,
  type Unsubscribe,
} from "firebase/firestore";

export type ReadMeter = { total: number; byCollection: Record<string, number> };

let meter: ReadMeter = { total: 0, byCollection: {} };
const listeners = new Set<() => void>();
const DEV = process.env.NODE_ENV !== "production";

function add(label: string, n: number) {
  if (n <= 0) return;
  meter = {
    total: meter.total + n,
    byCollection: { ...meter.byCollection, [label]: (meter.byCollection[label] ?? 0) + n },
  };
  if (typeof window !== "undefined") (window as unknown as { __ao26Reads?: ReadMeter }).__ao26Reads = meter;
  listeners.forEach((l) => l());
}

/** A query listener, metered under `label` (the collection name). */
export function meteredQuery(
  label: string,
  q: Query<DocumentData>,
  next: (s: QuerySnapshot<DocumentData>) => void,
  error: (e: FirestoreError) => void,
): Unsubscribe {
  if (DEV) console.info(`subscribed ${label}`);
  let first = true;
  const unsub = onSnapshot(
    q,
    (s) => {
      add(label, first ? Math.max(1, s.size) : s.docChanges().length);
      first = false;
      next(s);
    },
    error,
  );
  return () => {
    if (DEV) console.info(`unsubscribed ${label}`);
    unsub();
  };
}

/** A single-document listener, metered under `label`. */
export function meteredDoc(
  label: string,
  ref: DocumentReference<DocumentData>,
  next: (s: DocumentSnapshot<DocumentData>) => void,
  error: (e: FirestoreError) => void,
): Unsubscribe {
  if (DEV) console.info(`subscribed ${label}`);
  const unsub = onSnapshot(
    ref,
    (s) => {
      add(label, 1);
      next(s);
    },
    error,
  );
  return () => {
    if (DEV) console.info(`unsubscribed ${label}`);
    unsub();
  };
}

export async function meteredGetDocs(label: string, q: Query<DocumentData>): Promise<QuerySnapshot<DocumentData>> {
  const s = await getDocs(q);
  add(label, Math.max(1, s.size));
  return s;
}

export async function meteredGetDoc(label: string, ref: DocumentReference<DocumentData>): Promise<DocumentSnapshot<DocumentData>> {
  const s = await getDoc(ref);
  add(label, 1);
  return s;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
const EMPTY: ReadMeter = { total: 0, byCollection: {} };

export function useReadMeter(): ReadMeter {
  return useSyncExternalStore(subscribe, () => meter, () => EMPTY);
}

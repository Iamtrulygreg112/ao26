"use client";

// Shared, ref-counted Firestore listeners. Every live read in the app goes
// through useLive(key, start): however many components ask for the same key,
// exactly ONE listener exists. It starts with the first consumer and:
//   keepAlive: true  — stays open for the rest of the page load (data most
//                      screens show: events, linked accounts, drill scores);
//   keepAlive: false — closes when the last consumer unmounts (chat threads,
//                      group list, bot status, per-message requests).
// Release is deferred one microtask, so React Strict Mode's mount→unmount→
// mount and a route change that hands a key from one page to the next never
// tear the listener down and re-pay its initial reads.

import { useCallback, useSyncExternalStore } from "react";
import type { Unsubscribe } from "firebase/firestore";

export type Live<T> = { value: T | undefined; error: string | null };
export type Start<T> = (set: (value: T) => void, fail: (message: string) => void) => Unsubscribe;

type Entry = {
  snap: Live<unknown>;
  subs: Set<() => void>;
  unsub: Unsubscribe | null;
  keepAlive: boolean;
};

const entries = new Map<string, Entry>();
const NONE: Live<never> = { value: undefined, error: null };

function entryFor(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    e = { snap: NONE, subs: new Set(), unsub: null, keepAlive: false };
    entries.set(key, e);
  }
  return e;
}

function emit(e: Entry, snap: Live<unknown>) {
  e.snap = snap;
  e.subs.forEach((cb) => cb());
}

function retain<T>(key: string, start: Start<T>, keepAlive: boolean, cb: () => void): () => void {
  const e = entryFor(key);
  e.keepAlive ||= keepAlive;
  e.subs.add(cb);
  if (!e.unsub) {
    e.unsub = start(
      (value) => emit(e, { value, error: null }),
      (message) => emit(e, { value: e.snap.value, error: message }),
    );
  }
  return () => {
    e.subs.delete(cb);
    queueMicrotask(() => {
      if (e.subs.size === 0 && !e.keepAlive && e.unsub) {
        e.unsub();
        e.unsub = null;
        e.snap = NONE; // a later visit starts clean, never shows stale data as live
      }
    });
  };
}

/**
 * Subscribe to the shared listener `key` (null = subscribe to nothing).
 * `start` must be stable for a given key: it is only called when no listener
 * for that key is running.
 */
export function useLive<T>(key: string | null, start: Start<T>, { keepAlive = false }: { keepAlive?: boolean } = {}): Live<T> {
  // `start` is deliberately not a dep: identity changes every render, the key decides.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const subscribe = useCallback((cb: () => void) => (key ? retain(key, start, keepAlive, cb) : () => undefined), [key, keepAlive]);
  const get = useCallback(() => (key ? (entries.get(key)?.snap as Live<T> | undefined) ?? NONE : NONE), [key]);
  return useSyncExternalStore(subscribe, get, () => NONE);
}

/** Current value of a key without subscribing (e.g. to reuse data another screen already loaded). */
export function peekLive<T>(key: string): T | undefined {
  return entries.get(key)?.snap.value as T | undefined;
}

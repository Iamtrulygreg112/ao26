"use client";

// Drill scores. The scoreboard and the Home card share ONE drill_scores
// listener (lazy: started by the first of them, kept for the session). The
// /drill writer doesn't listen at all: it reads the member's own doc once per
// session (myDrillDoc) and keeps it current in memory after each write.

import { collection, doc } from "firebase/firestore";
import { db } from "./firebase";
import { peekLive, useLive, type Start } from "./live";
import { meteredGetDoc, meteredQuery } from "./readMeter";

export const DECK_KEYS = ["order", "members", "whois", "exec", "greek", "creed", "history"] as const;
export type DeckKey = (typeof DECK_KEYS)[number];

// drill_scores/{memberId} — written by the site for the logged-in member only
// (rules: memberId must match the doc id; only these keys).
export type DrillScoreDoc = {
  memberId: string;
  examBest?: number; // 0–100, never decreases
  examLast?: number; // 0–100, last finished mock midterm
  examAttempts?: number;
  greekBestMs?: number; // lower is better, never increases
  mastery?: Partial<Record<DeckKey, number>>; // integer percents
  creedBest?: number; // 0–100, never decreases
  lastActive: string; // ISO
  updatedAt: string; // ISO
};

/** Average of the deck percents (missing decks count as 0), or null when there is no mastery yet. */
export function masteryAvg(d: DrillScoreDoc | undefined): number | null {
  if (!d?.mastery) return null;
  const total = DECK_KEYS.reduce((s, k) => s + (d.mastery?.[k] ?? 0), 0);
  return Math.round(total / DECK_KEYS.length);
}

export const hasStarted = (d: DrillScoreDoc | undefined): boolean => !!d && ((d.examAttempts ?? 0) > 0 || typeof d.examBest === "number");

const startScores: Start<Map<string, DrillScoreDoc>> = (set, fail) =>
  meteredQuery(
    "drill_scores",
    collection(db, "drill_scores"),
    (s) => set(new Map(s.docs.map((d) => [d.id, d.data() as DrillScoreDoc]))),
    (e) => fail(e.message),
  );

const NO_SCORES = new Map<string, DrillScoreDoc>();

export function useDrillScores(): { scores: Map<string, DrillScoreDoc>; loaded: boolean; error: string | null } {
  const { value, error } = useLive("drill_scores", startScores, { keepAlive: true });
  return { scores: value ?? NO_SCORES, loaded: value !== undefined, error };
}

// ---- The /drill writer's own doc ----------------------------------------------

const mine = new Map<string, Promise<DrillScoreDoc | undefined>>();

/** The member's own drill_scores doc: from the shared listener if Home/board
 *  already loaded it, else ONE getDoc per session. */
export function myDrillDoc(memberId: string): Promise<DrillScoreDoc | undefined> {
  let p = mine.get(memberId);
  if (!p) {
    const shared = peekLive<Map<string, DrillScoreDoc>>("drill_scores");
    p = shared
      ? Promise.resolve(shared.get(memberId))
      : meteredGetDoc("drill_scores", doc(db, "drill_scores", memberId)).then((s) => (s.exists() ? (s.data() as DrillScoreDoc) : undefined));
    p.catch(() => mine.delete(memberId)); // a failed read is retried next time
    mine.set(memberId, p);
  }
  return p;
}

/** After a write: fold the written fields into the in-memory copy. */
export function rememberDrillWrite(memberId: string, written: Partial<DrillScoreDoc>): void {
  const p = mine.get(memberId) ?? Promise.resolve(undefined);
  mine.set(
    memberId,
    p.then((cur) => ({
      ...(cur ?? { memberId, lastActive: "", updatedAt: "" }),
      ...written,
      mastery: { ...(cur?.mastery ?? {}), ...(written.mastery ?? {}) },
    })),
  );
}

"use client";

// Live Signal-bot data (name + PIN session only; no Firebase Auth involved).
// The Pi bot writes these with a service account; the site only reads them.
//
// Both are LAZY shared listeners, not app-wide: the Pi rewrites a
// signal_groups doc on every message in any group and signal_meta/status every
// 60 s, so holding them on every page would cost each open phone a read per
// message / per minute all evening. Only the screens that show them subscribe
// (Chats, a thread, Send; bot status in ReactSheet, LinkCard, BotStatus), and
// a hand-off between those screens keeps the one listener open.

import { collection, doc, type DocumentData, type QuerySnapshot } from "firebase/firestore";
import { db } from "./firebase";
import { useLive, type Start } from "./live";
import { meteredDoc, meteredQuery } from "./readMeter";

// ---- Firestore contract (written by the bot) --------------------------------

// signal_groups/{groupDocId} — one per group the owner is in, enabled or not.
// groupDocId is the raw id with "/"→"_" and "+"→"-". Always use the `groupId`
// FIELD (raw, base64) when writing scheduled_sends.
export type SignalGroupDoc = {
  groupId: string;
  groupDocId: string;
  name: string;
  enabled: boolean;
  members: number | unknown; // a count in current docs
  lastMessageAt: string; // ISO
  lastMessageTs: number; // ms
  lastMessageText: string; // ≤ 80 chars, "📷 Photo" for a bare picture
  lastMessageAuthor: string;
  messageCount30d: number;
  updatedAt: string;
};

// signal_meta/status — heartbeat every 60s.
export type BotStatusDoc = {
  online: boolean;
  lastSeen: string; // ISO
  dryRun: boolean;
  armed: boolean;
  account: string;
  groupsEnabled: number;
  membersMapped: number;
  retentionDays?: number;
  likeQueue?: number;
  linkedAccounts?: number;
  version: string;
};

export type WithId<T> = T & { id: string };
export type SignalGroupRow = WithId<SignalGroupDoc>;

// ---- Hooks ------------------------------------------------------------------

export function rows<T>(snap: QuerySnapshot<DocumentData>): Array<WithId<T>> {
  return snap.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
}

const startGroups: Start<SignalGroupRow[]> = (set, fail) =>
  meteredQuery("signal_groups", collection(db, "signal_groups"), (s) => set(rows<SignalGroupDoc>(s)), (e) => fail(e.message));

const startStatus: Start<BotStatusDoc | null> = (set, fail) =>
  meteredDoc("signal_meta/status", doc(db, "signal_meta", "status"), (s) => set(s.exists() ? (s.data() as BotStatusDoc) : null), (e) => fail(e.message));

const NO_GROUPS: SignalGroupRow[] = [];

/** Every signal_groups doc (enabled or not). */
export function useSignalGroups(): { groups: SignalGroupRow[]; loaded: boolean; error: string | null } {
  const { value, error } = useLive("signal_groups", startGroups);
  return { groups: value ?? NO_GROUPS, loaded: value !== undefined, error };
}

/** signal_meta/status. `status` is null once loaded if the doc doesn't exist yet. */
export function useBotStatus(): { status: BotStatusDoc | null; loaded: boolean; error: string | null } {
  const { value, error } = useLive("signal_meta/status", startStatus);
  return { status: value ?? null, loaded: value !== undefined, error };
}

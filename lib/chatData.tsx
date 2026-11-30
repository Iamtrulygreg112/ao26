"use client";

// Live chat data: one open thread's messages, plus the per-message
// like_requests listener that only an open ReactSheet mounts. Nothing here is
// global — each thread/sheet holds its listener only while it is open.

import { useCallback, useMemo, useRef, useState } from "react";
import {
  collection,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type QueryDocumentSnapshot,
  type DocumentData,
} from "firebase/firestore";
import { db } from "./firebase";
import { useLive, type Start } from "./live";
import { meteredGetDocs, meteredQuery } from "./readMeter";
import { useSignalGroups, type SignalGroupRow, type WithId } from "./signalData";

// ---- Firestore contract (written by the bot) --------------------------------

export type AttachmentMeta = { type: "image" | "video" | "file"; name: string };

// signal_messages/{authorUuid}_{ts} (enabled groups) and owner_messages/… (the
// owner's other groups) — same shape. Metadata only; the site never loads media.
export type ChatMessageDoc = {
  groupId: string;
  groupDocId: string;
  groupName: string;
  authorUuid: string;
  authorMemberId: string | null;
  authorName: string;
  ts: number; // ms
  sentAt: string; // ISO
  text: string | null;
  attachments: AttachmentMeta[];
  quote: { authorName: string; text: string | null } | null;
  reactions: Record<string, number>; // every emoji, everyone — what Signal shows
  thumbs: number; // distinct mapped non-owner members with a 👍
  likedBy: string[]; // member ids
  notLikedBy: string[]; // member ids
  /** {memberId: emoji} — each mapped member's current reaction (owner included),
   *  emoji normalized (no skin tone / variation selector). Absent on docs the bot
   *  hasn't rewritten yet. */
  reactedBy?: Record<string, string>;
  unmappedReactors: number;
  ownerReacted: boolean;
  autoThumbed: boolean;
  updatedAt: string;
};
export type ChatMessageRow = WithId<ChatMessageDoc>;

export type LikeRequestStatus = "pending" | "sent" | "dry_run" | "skipped" | "failed";
// like_requests/{id} — CREATED BY THE SITE; the bot moves status along.
export type LikeRequestDoc = {
  messageId: string;
  memberId: string;
  requestedBy: string;
  /** The reaction to send. Absent = 👍 (requests from before any-emoji). */
  emoji?: string;
  status: LikeRequestStatus;
  createdAt: string;
  sentAt?: string;
  note?: string; // dry_run
  reason?: string; // skipped: "already reacted" | "not linked" | "unknown message" | "group not enabled" | "invalid emoji"
  error?: string; // failed
};
export type LikeRequestRow = WithId<LikeRequestDoc>;

export const collectionFor = (owner: boolean) => (owner ? "owner_messages" : "signal_messages");

const PAGE = 50;

// ---- Groups -------------------------------------------------------------------

/** Enabled groups newest-activity first (shared chats), and the owner-only rest. */
export function useGroups(): { shared: SignalGroupRow[]; ownerOnly: SignalGroupRow[]; loaded: boolean; error: string | null } {
  const { groups, loaded, error } = useSignalGroups();
  return useMemo(() => {
    const byRecent = (a: SignalGroupRow, b: SignalGroupRow) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "");
    return {
      shared: groups.filter((g) => g.enabled).sort(byRecent),
      ownerOnly: groups.filter((g) => !g.enabled).sort(byRecent),
      loaded,
      error,
    };
  }, [groups, loaded, error]);
}

// ---- One chat, paged ------------------------------------------------------------
//
// ONE live listener per open thread: the newest 50 (where groupDocId ==,
// orderBy ts desc, limit 50), shared through lib/live so a remount or Strict
// Mode never re-subscribes, torn down when the thread closes. A message that
// slides out of the 50 (a newer one arrived) stays on screen, just no longer
// live. "Load older" is a ONE-SHOT getDocs (startAfter the oldest seen, limit
// 50), never a listener, capped at MAX_PAGES pages in total per open thread.

export const MAX_PAGES = 10;

export type Chat = {
  messages: ChatMessageRow[];
  loaded: boolean;
  error: string | null;
  hasMore: boolean;
  /** True when "load older" stopped at MAX_PAGES, not at the start of the chat. */
  capped: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
};

type Window = {
  /** Every message the listener has delivered while open (live ones current). */
  rows: ChatMessageRow[];
  /** The oldest delivered doc — the cursor for the first "load older". */
  oldest: QueryDocumentSnapshot<DocumentData> | null;
  /** The first snapshot was a full page, so older messages may exist. */
  full: boolean;
};

function rowOf(d: QueryDocumentSnapshot<DocumentData>): ChatMessageRow {
  return { ...(d.data() as ChatMessageDoc), id: d.id };
}

function startWindow(col: string, groupDocId: string): Start<Window> {
  return (set, fail) => {
    const seen = new Map<string, ChatMessageRow>();
    let oldest: QueryDocumentSnapshot<DocumentData> | null = null;
    let full = false;
    return meteredQuery(
      col,
      query(collection(db, col), where("groupDocId", "==", groupDocId), orderBy("ts", "desc"), limit(PAGE)),
      (s) => {
        // Any full page (a cache-served first snapshot may be partial).
        if (s.size === PAGE) full = true;
        for (const ch of s.docChanges()) {
          // "removed" = slid out of the newest 50: keep showing it.
          if (ch.type !== "removed") seen.set(ch.doc.id, rowOf(ch.doc));
        }
        for (const d of s.docs) {
          if (!oldest || (d.data() as ChatMessageDoc).ts < (oldest.data() as ChatMessageDoc).ts) oldest = d;
        }
        set({ rows: [...seen.values()], oldest, full });
      },
      (e) => fail(e.message),
    );
  };
}

type Older = {
  key: string;
  rows: ChatMessageRow[];
  cursor: QueryDocumentSnapshot<DocumentData> | null;
  pages: number; // older pages fetched
  more: boolean;
};

export function useChat(groupDocId: string, { owner = false }: { owner?: boolean } = {}): Chat {
  const col = collectionFor(owner);
  const key = `${col}:${groupDocId}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const start = useMemo(() => startWindow(col, groupDocId), [key]);
  const live = useLive<Window>(key, start);
  const [older, setOlder] = useState<Older | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const inFlight = useRef(false);

  const mine = older?.key === key ? older : null;
  const win = live.value;

  const messages = useMemo(() => {
    const byId = new Map<string, ChatMessageRow>();
    for (const m of mine?.rows ?? []) byId.set(m.id, m);
    for (const m of win?.rows ?? []) byId.set(m.id, m); // live wins
    return [...byId.values()].sort((a, b) => a.ts - b.ts);
  }, [mine, win]);

  const pagesUsed = 1 + (mine?.pages ?? 0);
  const moreExists = mine ? mine.more : (win?.full ?? false);
  const capped = moreExists && pagesUsed >= MAX_PAGES;
  const hasMore = moreExists && !capped;

  const loadOlder = useCallback(() => {
    if (inFlight.current || !hasMore || !win) return;
    const cursor = mine ? mine.cursor : win.oldest;
    if (!cursor) return;
    inFlight.current = true;
    setLoadingOlder(true);
    meteredGetDocs(
      col,
      query(collection(db, col), where("groupDocId", "==", groupDocId), orderBy("ts", "desc"), startAfter(cursor), limit(PAGE)),
    )
      .then((s) => {
        setOlder((prev) => {
          const base = prev?.key === key ? prev : { key, rows: [], cursor: null, pages: 0, more: true };
          return {
            key,
            rows: [...base.rows, ...s.docs.map(rowOf)],
            cursor: s.docs.length > 0 ? s.docs[s.docs.length - 1] : base.cursor,
            pages: base.pages + 1,
            more: s.size === PAGE,
          };
        });
      })
      .catch((e: Error) => setOlderError(e.message))
      .finally(() => {
        inFlight.current = false;
        setLoadingOlder(false);
      });
  }, [hasMore, win, mine, col, groupDocId, key]);

  return {
    messages,
    loaded: win !== undefined,
    error: live.error ?? olderError,
    hasMore,
    capped,
    loadingOlder,
    loadOlder,
  };
}

// ---- Per-message (only while a ReactSheet is open) ----------------------------

function startRequestsFor(messageId: string): Start<LikeRequestRow[]> {
  return (set, fail) =>
    meteredQuery(
      "like_requests",
      query(collection(db, "like_requests"), where("messageId", "==", messageId)),
      (s) => {
        const rows = s.docs.map((d) => ({ ...(d.data() as LikeRequestDoc), id: d.id }));
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        set(rows);
      },
      (e) => fail(e.message),
    );
}

const NO_REQUESTS: LikeRequestRow[] = [];

/**
 * Every like_requests doc for one message, newest first — only while that
 * message's ReactSheet is open. Single-field filter: no index needed. (At most
 * a few dozen docs: one per person asked for, so no status filter / limit,
 * which would also need a composite index and hide the Failed/Skipped lines.)
 */
export function useLikeRequestsFor(messageId: string): { requests: LikeRequestRow[]; loaded: boolean; error: string | null } {
  const start = useMemo(() => startRequestsFor(messageId), [messageId]);
  const { value, error } = useLive(`like_requests:${messageId}`, start);
  return { requests: value ?? NO_REQUESTS, loaded: value !== undefined, error };
}

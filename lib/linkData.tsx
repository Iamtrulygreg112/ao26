"use client";

// Live Signal-link data, all through the shared listener store (lib/live):
//   linked_accounts — ONE listener for the whole session (29 docs), shared by
//     Home, People, Link, chat threads and the ReactSheet;
//   link_requests   — one listener per member while a LinkCard shows it.

import { useMemo } from "react";
import { collection, query, where } from "firebase/firestore";
import { db } from "./firebase";
import { useLive, type Start } from "./live";
import { meteredQuery } from "./readMeter";
import type { WithId } from "./types";

// ---- Firestore contract -------------------------------------------------------

export type LinkRequestStatus = "pending" | "queued" | "waiting" | "linked" | "expired" | "superseded" | "failed";

// link_requests/{autoId} — CREATED BY THE SITE as "pending"; the bot moves
// status along and adds the other fields. The site never updates a request.
export type LinkRequestDoc = {
  memberId: string;
  requestedBy: string; // session id
  status: LinkRequestStatus;
  createdAt: string; // ISO
  // Set by the bot on "queued" (all link slots busy): 1-based place in line.
  position?: number;
  // Set by the bot on "superseded" (a newer request for the same member won).
  supersededBy?: string;
  // Set by the bot on "waiting".
  uri?: string; // sgnl://linkdevice?... — rendered as the QR
  expiresAt?: string; // ISO
  // Set by the bot on "linked".
  linkedAt?: string; // ISO
  // Set by the bot on "failed".
  error?: string;
};

// linked_accounts/{memberId} — bot-written. The doc also carries `number` and
// `uuid`; they are deliberately left out of this type so nothing renders them.
export type LinkedAccountDoc = {
  memberId: string;
  deviceName: string;
  linkedAt: string; // ISO
  status: "linked" | "gone";
};

export type LinkRequestRow = WithId<LinkRequestDoc>;
export type LinkedAccountRow = WithId<LinkedAccountDoc>;

export type LinkedNow = LinkedAccountDoc & { status: "linked" };
export const isLinked = (a: LinkedAccountDoc | null | undefined): a is LinkedNow => a?.status === "linked";

/** A request the bot is still working on (or about to): pending, or waiting with time left. */
export function isActiveRequest(r: LinkRequestDoc, now: number): boolean {
  if (r.status === "pending" || r.status === "queued") return true;
  if (r.status !== "waiting") return false;
  const expires = r.expiresAt ? new Date(r.expiresAt).getTime() : NaN;
  return !Number.isFinite(expires) || expires > now;
}

// ---- Hooks --------------------------------------------------------------------

const startAccounts: Start<Map<string, LinkedAccountRow>> = (set, fail) =>
  meteredQuery(
    "linked_accounts",
    collection(db, "linked_accounts"),
    (s) => set(new Map(s.docs.map((d) => [d.id, { ...(d.data() as LinkedAccountDoc), id: d.id }]))),
    (e) => fail(e.message),
  );

const NO_ACCOUNTS = new Map<string, LinkedAccountRow>();

/** Every linked_accounts doc, keyed by memberId. `loaded` once the first snapshot lands. */
export function useLinkedAccounts(): { accounts: Map<string, LinkedAccountRow>; loaded: boolean; error: string | null } {
  const { value, error } = useLive("linked_accounts", startAccounts, { keepAlive: true });
  return { accounts: value ?? NO_ACCOUNTS, loaded: value !== undefined, error };
}

/** One member's linked_accounts doc, from the shared listener. `undefined` = not delivered yet; `null` = delivered, missing. */
export function useLinkedAccount(memberId: string): { account: LinkedAccountRow | null | undefined; error: string | null } {
  const { accounts, loaded, error } = useLinkedAccounts();
  return { account: loaded ? (accounts.get(memberId) ?? null) : undefined, error };
}

function startRequests(memberId: string): Start<LinkRequestRow[]> {
  return (set, fail) =>
    meteredQuery(
      "link_requests",
      query(collection(db, "link_requests"), where("memberId", "==", memberId)),
      (s) => {
        const rows = s.docs.map((d) => ({ ...(d.data() as LinkRequestDoc), id: d.id }));
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        set(rows);
      },
      (e) => fail(e.message),
    );
}

const NO_REQUESTS: LinkRequestRow[] = [];

/**
 * Every link_requests doc for one member, newest first, live. Used to attach
 * to a request that is already pending/waiting (after a reload, or one the
 * owner made for this member) instead of creating another one — the Pi runs
 * one link session at a time, so extra requests only lengthen the queue.
 * Single-field filter only (no orderBy), so no composite index is needed.
 * A request the card just created arrives here too (it is for this member),
 * so there is no separate per-request listener.
 */
export function useLinkRequests(memberId: string): { requests: LinkRequestRow[]; loaded: boolean; error: string | null } {
  const start = useMemo(() => startRequests(memberId), [memberId]);
  const { value, error } = useLive(`link_requests:${memberId}`, start);
  return { requests: value ?? NO_REQUESTS, loaded: value !== undefined, error };
}

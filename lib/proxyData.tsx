"use client";

// Proxy send: one text message from a linked pledge's own Signal account into
// an enabled group. Every pledge consented in writing; each can switch
// "others may send as me" off at any time (proxy_access/{me}), and the bot
// re-reads that switch right before every send.
//
// The site only CREATES proxy_sends docs and writes its own proxy_access doc;
// the bot owns every status transition. Reads: proxy_access (≤ 29 docs, only
// while /proxy is open) and the ONE request this browser is waiting on.

import { Bytes, addDoc, collection, doc, query, setDoc, updateDoc, where } from "firebase/firestore";
import { db } from "./firebase";
import { nowISO } from "./dates";
import { useLive, type Start } from "./live";
import { meteredDoc, meteredQuery } from "./readMeter";
import type { SignalGroupRow, WithId } from "./signalData";

export const MAX_PROXY_TEXT = 2000;
export const MAX_PROXY_FILES = 6;
export const MAX_FILE_BYTES = 50 * 1024 * 1024; // one photo/video (the bot's limit too)
export const MAX_MEDIA_BYTES = 60 * 1024 * 1024; // a whole send
// Firestore docs cap at 1 MiB, so media travels in ≤ 900 KiB chunks under
// proxy_sends/{id}/chunks/{file}_{part}; the bot rebuilds the files and deletes them.
export const CHUNK_BYTES = 900 * 1024;
const PARALLEL_CHUNKS = 3;

export type ProxySendStatus = "uploading" | "pending" | "sending" | "sent" | "dry_run" | "skipped" | "failed";
export type ProxyMedia = { mime: string; size: number; parts: number };

// proxy_sends/{id} — CREATED BY THE SITE; the bot moves status along.
export type ProxySendDoc = {
  memberId: string;
  groupId: string; // raw Signal group id (the send target)
  groupDocId: string;
  groupName: string;
  text: string;
  media?: ProxyMedia[];
  status: ProxySendStatus;
  createdAt: string;
  sentAt?: string;
  note?: string; // dry_run
  reason?: string; // skipped: "not linked" | "group not enabled" | "invalid text" | "access off" | "invalid media"
  error?: string; // failed
  finishedAt?: string;
};
export type ProxySendRow = WithId<ProxySendDoc>;

// proxy_access/{memberId} — written by that member from their own session.
// Missing doc = allowed (the default everyone consented to).
export type ProxyAccessDoc = { memberId: string; allowOthers: boolean; updatedAt: string };

export const isInFlight = (s: ProxySendDoc | null | undefined) =>
  s?.status === "uploading" || s?.status === "pending" || s?.status === "sending";

// ---- Access switches ------------------------------------------------------------

const startAccess: Start<Map<string, boolean>> = (set, fail) =>
  meteredQuery(
    "proxy_access",
    collection(db, "proxy_access"),
    (s) => set(new Map(s.docs.map((d) => [d.id, (d.data() as ProxyAccessDoc).allowOthers !== false]))),
    (e) => fail(e.message),
  );

const NO_ACCESS = new Map<string, boolean>();

/** memberId → may others send as them. Absent from the map = allowed. */
export function useProxyAccess(): { allowed: (memberId: string) => boolean; loaded: boolean; error: string | null } {
  const { value, error } = useLive("proxy_access", startAccess);
  const map = value ?? NO_ACCESS;
  return { allowed: (id) => map.get(id) !== false, loaded: value !== undefined, error };
}

export async function setProxyAccess(memberId: string, allowOthers: boolean): Promise<void> {
  const data: ProxyAccessDoc = { memberId, allowOthers, updatedAt: nowISO() };
  await setDoc(doc(db, "proxy_access", memberId), data);
}

// ---- Recent sends (the "someone already sent as Berk" warning) ------------------

export const RECENT_MS = 10 * 60 * 1000;

/** A send that did (or still will) go out — not skipped, failed or a dry run. */
export const countsAsSent = (s: ProxySendDoc) => s.status !== "skipped" && s.status !== "failed" && s.status !== "dry_run";

// One listener while /proxy is open: every proxy send created since 10 minutes
// before the page opened (a single-field range, so no composite index). The
// page filters it to the last 10 minutes as time passes.
const startRecent: Start<ProxySendRow[]> = (set, fail) =>
  meteredQuery(
    "proxy_sends",
    query(collection(db, "proxy_sends"), where("createdAt", ">=", new Date(Date.now() - RECENT_MS).toISOString())),
    (s) => set(s.docs.map((d) => ({ ...(d.data() as ProxySendDoc), id: d.id }))),
    (e) => fail(e.message),
  );

const NO_SENDS: ProxySendRow[] = [];

export function useRecentProxySends(): ProxySendRow[] {
  return useLive("proxy_sends:recent", startRecent).value ?? NO_SENDS;
}

// Sends THIS browser created, so a warning is only about someone else's send.
// Nothing about who sent what is stored anywhere else.
const MINE_KEY = "ao26_proxy_mine";

export function myProxySendIds(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(MINE_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

export function rememberMyProxySend(id: string) {
  try {
    const ids = [...myProxySendIds(), id].slice(-50);
    localStorage.setItem(MINE_KEY, JSON.stringify(ids));
  } catch {
    // private mode: the warning may then also show for your own sends
  }
}

// ---- The one request this browser is waiting on ------------------------------------

function startRequest(id: string): Start<ProxySendRow | null> {
  return (set, fail) =>
    meteredDoc(
      "proxy_sends",
      doc(db, "proxy_sends", id),
      (s) => set(s.exists() ? { ...(s.data() as ProxySendDoc), id: s.id } : null),
      (e) => fail(e.message),
    );
}

/** Live view of one proxy_sends doc (null id = nothing). `undefined` = not loaded yet. */
export function useProxySend(id: string | null): { send: ProxySendRow | null | undefined; error: string | null } {
  // useLive calls start only when no listener for the key is running, so a new
  // closure per render is fine; the key decides.
  const { value, error } = useLive(id ? `proxy_sends/${id}` : null, startRequest(id ?? ""));
  return { send: id ? value : null, error };
}

export type ProxyFile = { blob: Blob; mime: string };

/**
 * One message as `memberId` into `group`: text and/or up to 6 photos/videos.
 * Text only → one "pending" doc. With media → an "uploading" doc, then every
 * chunk, then the flip to "pending" (the bot only picks up pending docs, so it
 * never sees half a video). `onProgress(sent, total)` reports media bytes.
 * Returns the request id as soon as the doc exists (via `onCreated`) and again
 * when everything is uploaded.
 */
export async function requestProxySend(
  memberId: string,
  group: SignalGroupRow,
  text: string,
  files: ProxyFile[] = [],
  { onCreated, onProgress }: { onCreated?: (id: string) => void; onProgress?: (sent: number, total: number) => void } = {},
): Promise<string> {
  if (files.length > MAX_PROXY_FILES) throw new Error(`Up to ${MAX_PROXY_FILES} photos/videos.`);
  const total = files.reduce((n, f) => n + f.blob.size, 0);
  if (files.some((f) => f.blob.size > MAX_FILE_BYTES)) throw new Error(`Each file must be under ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  if (total > MAX_MEDIA_BYTES) throw new Error(`All files together must be under ${MAX_MEDIA_BYTES / 1024 / 1024} MB.`);
  if (text.trim() === "" && files.length === 0) throw new Error("Add a message or a photo/video.");

  const media: ProxyMedia[] = files.map((f) => ({ mime: f.mime, size: f.blob.size, parts: Math.ceil(f.blob.size / CHUNK_BYTES) }));
  const base = { memberId, groupId: group.groupId, groupDocId: group.groupDocId, groupName: group.name, text, createdAt: nowISO() };

  if (files.length === 0) {
    const data: ProxySendDoc = { ...base, status: "pending" };
    const ref = await addDoc(collection(db, "proxy_sends"), data);
    onCreated?.(ref.id);
    return ref.id;
  }

  const ref = doc(collection(db, "proxy_sends"));
  const data: ProxySendDoc = { ...base, media, status: "uploading" };
  await setDoc(ref, data);
  onCreated?.(ref.id);

  const jobs = files.flatMap((f, file) => Array.from({ length: media[file].parts }, (_, part) => ({ f, file, part })));
  let sent = 0;
  onProgress?.(0, total);
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const { f, file, part } = jobs[next++];
      const slice = f.blob.slice(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES);
      const bytes = Bytes.fromUint8Array(new Uint8Array(await slice.arrayBuffer()));
      await setDoc(doc(db, "proxy_sends", ref.id, "chunks", `${file}_${part}`), { file, part, data: bytes });
      sent += slice.size;
      onProgress?.(sent, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, jobs.length) }, worker));
  await updateDoc(ref, { status: "pending" });
  return ref.id;
}

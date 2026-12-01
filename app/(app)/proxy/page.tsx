"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSession } from "@/lib/useSession";
import { MEMBERS, OWNER_ID } from "@/lib/config";
import { isLinked, useLinkedAccounts } from "@/lib/linkData";
import { useBotStatus, useSignalGroups, type SignalGroupRow } from "@/lib/signalData";
import {
  MAX_FILE_BYTES,
  MAX_MEDIA_BYTES,
  MAX_PROXY_FILES,
  MAX_PROXY_TEXT,
  RECENT_MS,
  countsAsSent,
  isInFlight,
  myProxySendIds,
  rememberMyProxySend,
  requestProxySend,
  setProxyAccess,
  useProxyAccess,
  useProxySend,
  useRecentProxySends,
  type ProxySendRow,
} from "@/lib/proxyData";
import { compressImage, formatBytes } from "@/lib/photos";
import { colorFor, initials } from "@/lib/colors";
import { errorText } from "@/lib/writes";
import ConfirmDialog from "@/components/ConfirmDialog";
import Spinner from "@/components/Spinner";

const OFFLINE_AFTER_MS = 3 * 60 * 1000;
// The owner's own account is the bot's main account (that's /send), not a linked one.
const PEOPLE = MEMBERS.filter((m) => m.id !== OWNER_ID);

// ---- The request this browser is waiting on (survives a reload) ----------------

const CURRENT_KEY = "ao26_proxy_current";
const CURRENT_EVENT = "ao26-proxy-current";

function readCurrent(): string | null {
  try {
    return localStorage.getItem(CURRENT_KEY);
  } catch {
    return null;
  }
}
function writeCurrent(id: string | null) {
  try {
    if (id) localStorage.setItem(CURRENT_KEY, id);
    else localStorage.removeItem(CURRENT_KEY);
  } catch {
    // private mode: the lock just won't survive a reload
  }
  window.dispatchEvent(new Event(CURRENT_EVENT));
}
function subscribeCurrent(cb: () => void) {
  window.addEventListener(CURRENT_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(CURRENT_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// ---- Media picked for the next send ------------------------------------------------

type Item = { key: string; kind: "photo" | "video"; blob: Blob; mime: string; url: string };

/** Photos are re-encoded like /send's (≤ 650 KB JPEG, no EXIF/location); GIFs
 *  and anything the browser can't decode go as-is. Videos always go as-is. */
async function toItem(file: File): Promise<Item> {
  const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 8)}`;
  const video = file.type.startsWith("video/");
  if (!video && !file.type.startsWith("image/")) throw new Error(`${file.name || "That file"} isn't a photo or video.`);
  let blob: Blob = file;
  let mime = file.type;
  if (!video && file.type !== "image/gif") {
    try {
      blob = (await compressImage(file)).blob;
      mime = "image/jpeg";
    } catch {
      // keep the original
    }
  }
  if (blob.size > MAX_FILE_BYTES) throw new Error(`${file.name || "That file"} is over ${formatBytes(MAX_FILE_BYTES)}.`);
  return { key, kind: video ? "video" : "photo", blob, mime, url: URL.createObjectURL(blob) };
}

function mediaSummary(media: ProxySendRow["media"]): string | null {
  if (!media || media.length === 0) return null;
  const v = media.filter((m) => m.mime.startsWith("video/")).length;
  const ph = media.length - v;
  return [ph && `📷 ${ph} photo${ph === 1 ? "" : "s"}`, v && `🎬 ${v} video${v === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
}

/** "2 photos and 1 video" */
function countLabel(items: Item[]): string {
  const v = items.filter((i) => i.kind === "video").length;
  const ph = items.length - v;
  const part = (n: number, w: string) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  return [part(ph, "photo"), part(v, "video")].filter(Boolean).join(" and ");
}

const firstName = (name: string) => name.split(" ")[0] ?? name;
const nameOf = (id: string) => MEMBERS.find((m) => m.id === id)?.name ?? id;

// ---- Pieces ------------------------------------------------------------------------

function AccessCard({ memberId }: { memberId: string }) {
  const { allowed, loaded } = useProxyAccess();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = allowed(memberId);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      await setProxyAccess(memberId, !on);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2 rounded-xl border border-border bg-surface p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">Let others send as me</p>
          <p className="text-sm text-muted">
            {on ? "On — anyone can send a message from your Signal." : "Off — nobody can send as you."}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Let others send as me"
          disabled={!loaded || busy}
          onClick={toggle}
          className={`relative h-8 w-14 shrink-0 rounded-full transition disabled:opacity-60 ${on ? "bg-azure" : "bg-surface2 ring-1 ring-border"}`}
        >
          <span className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all ${on ? "left-7" : "left-1"}`} aria-hidden />
        </button>
      </div>
      {error && <p className="text-sm text-danger">{error}</p>}
    </section>
  );
}

function StatusCard({ send, progress, onDone }: { send: ProxySendRow; progress: { sent: number; total: number } | null; onDone: () => void }) {
  const who = firstName(nameOf(send.memberId));
  const head = `As ${who} → ${send.groupName}`;
  const media = mediaSummary(send.media);
  const preview = (
    <>
      {send.text && <p className="line-clamp-2 text-sm text-muted">&ldquo;{send.text}&rdquo;</p>}
      {media && <p className="text-sm text-muted">{media}</p>}
    </>
  );
  const frame = "space-y-2 rounded-xl border p-4";

  if (isInFlight(send)) {
    return (
      <section className={`${frame} border-azure/30 bg-azure/5`} aria-live="polite">
        <p className="flex items-center gap-2 text-sm font-medium">
          <Spinner /> {send.status === "sending" ? "Sending…" : send.status === "uploading" ? "Uploading…" : "Queued…"}{" "}
          <span className="text-muted">{head}</span>
        </p>
        {send.status === "uploading" && progress && progress.total > 0 && (
          <div className="space-y-1">
            <div className="h-1.5 overflow-hidden rounded-full bg-surface2">
              <div className="h-full rounded-full bg-azure transition-all" style={{ width: `${Math.round((100 * progress.sent) / progress.total)}%` }} />
            </div>
            <p className="text-[11px] tabular-nums text-muted">
              {formatBytes(progress.sent)} / {formatBytes(progress.total)} — keep this page open
            </p>
          </div>
        )}
        {preview}
      </section>
    );
  }

  const tone =
    send.status === "sent"
      ? "border-border bg-surface"
      : send.status === "dry_run"
        ? "border-gold/30 bg-gold/10"
        : "border-danger/30 bg-danger/10";
  const label =
    send.status === "sent"
      ? "Sent ✓"
      : send.status === "dry_run"
        ? "DRY RUN — nothing was sent"
        : send.status === "skipped"
          ? `Not sent · ${send.reason === "access off" ? `${who} turned this off` : (send.reason ?? "skipped")}`
          : `Failed · ${send.error ?? "unknown error"}`;

  return (
    <section className={`${frame} ${tone}`} aria-live="polite">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-sm font-medium ${send.status === "sent" ? "text-green-500" : send.status === "dry_run" ? "text-gold" : "text-danger"}`}>{label}</p>
        <button type="button" onClick={onDone} className="shrink-0 text-sm text-muted transition hover:text-text">
          Dismiss
        </button>
      </div>
      <p className="text-sm text-muted">{head}</p>
      {preview}
    </section>
  );
}

// ---- Page ----------------------------------------------------------------------------

export default function ProxyPage() {
  const { hydrated, session } = useSession();
  const { accounts, loaded: accountsLoaded, error: accountsError } = useLinkedAccounts();
  const { allowed, loaded: accessLoaded, error: accessError } = useProxyAccess();
  const { groups } = useSignalGroups();
  const { status: bot, loaded: botLoaded } = useBotStatus();
  const now = useNow(15_000);

  const currentId = useSyncExternalStore(subscribeCurrent, readCurrent, () => null);
  const { send: current, error: currentError } = useProxySend(currentId);
  const recent = useRecentProxySends();

  const [memberId, setMemberId] = useState<string | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [adding, setAdding] = useState(0);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ sent: number; total: number } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Release preview object URLs when the page goes away.
  const itemsRef = useRef<Item[]>([]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => () => itemsRef.current.forEach((i) => URL.revokeObjectURL(i.url)), []);

  if (!hydrated) return null;
  if (!session) return <p className="pt-8 text-center text-muted">Log in first.</p>;

  const enabled = groups.filter((g) => g.enabled).sort((a, b) => a.name.localeCompare(b.name));
  const group: SignalGroupRow | null = enabled.find((g) => g.groupId === groupId) ?? null;
  const sendable = (id: string) => isLinked(accounts.get(id)) && allowed(id);
  const who = memberId && sendable(memberId) ? memberId : null;

  // Someone else already sent as this person in the last 10 minutes → warn.
  const mine = myProxySendIds();
  const already = who
    ? (recent
        .filter((r) => r.memberId === who && countsAsSent(r) && !mine.has(r.id) && now - new Date(r.createdAt).getTime() < RECENT_MS)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null)
    : null;
  const alreadyMins = already ? Math.max(1, Math.round((now - new Date(already.createdAt).getTime()) / 60000)) : 0;

  const lastSeenMs = bot ? new Date(bot.lastSeen).getTime() : NaN;
  const online = Number.isFinite(lastSeenMs) && now - lastSeenMs < OFFLINE_AFTER_MS;
  // One at a time: nothing new until the last one is finished.
  const busy = currentId !== null && (current === undefined || isInFlight(current));
  const mediaBytes = items.reduce((n, i) => n + i.blob.size, 0);
  const ready =
    who !== null &&
    group !== null &&
    (text.trim() !== "" || items.length > 0) &&
    text.length <= MAX_PROXY_TEXT &&
    mediaBytes <= MAX_MEDIA_BYTES &&
    adding === 0 &&
    online &&
    !busy;

  async function addFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    const files = Array.from(list);
    const room = MAX_PROXY_FILES - items.length;
    const accepted = files.slice(0, Math.max(0, room));
    const errs: string[] = [];
    if (files.length > accepted.length) errs.push(`Up to ${MAX_PROXY_FILES} photos/videos — ${files.length - accepted.length} skipped.`);
    setFileErrors([]);
    setAdding((n) => n + accepted.length);
    await Promise.all(
      accepted.map(async (file) => {
        try {
          const item = await toItem(file);
          setItems((xs) => (xs.length < MAX_PROXY_FILES ? [...xs, item] : xs));
        } catch (err) {
          errs.push(errorText(err));
        } finally {
          setAdding((n) => n - 1);
        }
      }),
    );
    if (errs.length > 0) setFileErrors(errs);
    if (fileInput.current) fileInput.current.value = "";
  }

  function removeItem(key: string) {
    setItems((xs) => {
      const gone = xs.find((x) => x.key === key);
      if (gone) URL.revokeObjectURL(gone.url);
      return xs.filter((x) => x.key !== key);
    });
  }

  async function submit() {
    if (!who || !group) return;
    const picked = items;
    const files = picked.map((i) => ({ blob: i.blob, mime: i.mime }));
    setConfirming(false);
    setSendError(null);
    setProgress(null);
    try {
      await requestProxySend(who, group, text, files, {
        onCreated: (id) => {
          rememberMyProxySend(id);
          writeCurrent(id);
          setText("");
          setItems([]);
          picked.forEach((i) => URL.revokeObjectURL(i.url));
        },
        onProgress: (sent, total) => setProgress({ sent, total }),
      });
    } catch (err) {
      // A half-finished upload never sends (the bot ignores "uploading" docs and
      // sweeps them after an hour), so unlock and let them try again.
      writeCurrent(null);
      setSendError(`Couldn't send: ${errorText(err)}`);
    } finally {
      setProgress(null);
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Proxy send</h1>

      {session.id !== OWNER_ID && <AccessCard memberId={session.id} />}

      {current && <StatusCard send={current} progress={progress} onDone={() => writeCurrent(null)} />}
      {sendError && <p className="text-sm text-danger">{sendError}</p>}
      {currentError && <p className="text-sm text-danger">{currentError}</p>}

      {/* 1 · Account */}
      <section className="space-y-2">
        <p className="text-xs uppercase tracking-widest text-muted">Send as</p>
        {/* A failed access read still shows the list: the bot re-checks access on every send. */}
        {!accountsLoaded || (!accessLoaded && !accessError) ? (
          <p className="flex items-center gap-2 text-sm text-muted">
            <Spinner /> Loading…
          </p>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {PEOPLE.map((m) => {
              const linked = isLinked(accounts.get(m.id));
              const ok = linked && allowed(m.id);
              const c = colorFor(m.name);
              const selected = who === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  disabled={!ok}
                  aria-pressed={selected}
                  onClick={() => setMemberId(m.id)}
                  className={`flex h-12 min-w-0 items-center gap-2 rounded-xl border px-2.5 text-left text-sm transition contain-inline-size active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 ${
                    selected ? "border-azure bg-azure/10" : "border-border bg-surface hover:bg-surface2"
                  }`}
                >
                  <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${c.avatar}`} aria-hidden>
                    {initials(m.name)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate font-medium ${selected ? "text-azure" : ""}`}>
                      {m.name}
                      {m.id === session.id && <span className="text-muted"> (you)</span>}
                    </span>
                    {!ok && <span className="block truncate text-[11px] text-muted">{linked ? "turned off" : "not linked"}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {already && who && (
          <div className="space-y-1 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm" role="alert">
            <p className="font-medium text-gold">⚠️ This message was already sent by someone else</p>
            <p className="text-muted">
              Someone sent as {firstName(nameOf(who))} to {already.groupName} {alreadyMins} min ago
              {already.text ? <>: &ldquo;<span className="line-clamp-2 inline">{already.text}</span>&rdquo;</> : mediaSummary(already.media) ? ` (${mediaSummary(already.media)})` : ""}
            </p>
            <p className="text-muted">Check the chat before sending again.</p>
          </div>
        )}
        {accountsError && <p className="text-sm text-danger">{accountsError}</p>}
        {accessError && <p className="text-sm text-danger">{accessError}</p>}
      </section>

      {/* 2 · Group */}
      <section className="space-y-2">
        <p className="text-xs uppercase tracking-widest text-muted">To</p>
        {enabled.length === 0 ? (
          <p className="text-sm text-muted">No active chats yet.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {enabled.map((g) => (
              <button
                key={g.id}
                type="button"
                aria-pressed={groupId === g.groupId}
                onClick={() => setGroupId(g.groupId)}
                className={`h-9 rounded-full border px-3.5 text-sm font-medium transition active:scale-[0.98] ${
                  groupId === g.groupId ? "border-azure bg-azure/10 text-azure" : "border-border bg-surface2 text-muted hover:text-text"
                }`}
              >
                {g.name}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 3 · Message */}
      <section className="space-y-1">
        <label htmlFor="proxy-text" className="text-xs uppercase tracking-widest text-muted">
          Message
        </label>
        <textarea
          id="proxy-text"
          value={text}
          maxLength={MAX_PROXY_TEXT}
          rows={4}
          onChange={(e) => setText(e.target.value)}
          placeholder={who ? `Say something as ${firstName(nameOf(who))}…` : "Pick who to send as first"}
          className="w-full rounded-xl border border-border bg-surface2 px-3 py-2 text-sm outline-none focus:border-azure"
        />
        <p className={`text-right text-[11px] tabular-nums ${text.length >= MAX_PROXY_TEXT ? "text-danger" : "text-muted"}`}>
          {text.length} / {MAX_PROXY_TEXT}
        </p>
      </section>

      {/* 4 · Photos & videos */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-xs uppercase tracking-widest text-muted">Photos &amp; videos</p>
          <span className={`text-[11px] tabular-nums ${mediaBytes > MAX_MEDIA_BYTES ? "text-danger" : "text-muted"}`}>
            {items.length} / {MAX_PROXY_FILES}
            {items.length > 0 && ` · ${formatBytes(mediaBytes)}`}
          </span>
        </div>
        <input ref={fileInput} type="file" accept="image/*,video/*" multiple className="hidden" onChange={(e) => addFiles(e.target.files)} />
        <div className="flex flex-wrap gap-2">
          {items.map((i) => (
            <div key={i.key} className="relative h-20 w-20 overflow-hidden rounded-xl border border-border bg-surface2">
              {i.kind === "video" ? (
                <video src={i.url} muted playsInline preload="metadata" className="h-full w-full object-cover" />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element -- local object URL, not an optimizable asset
                <img src={i.url} alt="" className="h-full w-full object-cover" />
              )}
              <span className="absolute inset-x-0 bottom-0 bg-bg/70 px-1 text-center text-[10px] tabular-nums text-text">
                {i.kind === "video" ? "🎬 " : ""}
                {formatBytes(i.blob.size)}
              </span>
              <button
                type="button"
                aria-label="Remove"
                onClick={() => removeItem(i.key)}
                className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-bg/80 text-text"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
          ))}
          {adding > 0 && (
            <div className="flex h-20 w-20 items-center justify-center rounded-xl border border-border bg-surface2">
              <Spinner />
            </div>
          )}
          {items.length < MAX_PROXY_FILES && (
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="flex h-20 w-20 flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-border text-xs text-muted transition hover:border-azure hover:text-text"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M12 5v14M5 12h14" />
              </svg>
              Add
            </button>
          )}
        </div>
        {mediaBytes > MAX_MEDIA_BYTES && <p className="text-sm text-danger">Over {formatBytes(MAX_MEDIA_BYTES)} in total — remove something.</p>}
        {fileErrors.map((e) => (
          <p key={e} className="text-sm text-danger">
            {e}
          </p>
        ))}
      </section>

      <div className="space-y-2">
        <button
          type="button"
          disabled={!ready}
          onClick={() => setConfirming(true)}
          className="h-11 w-full rounded-xl bg-azure px-4 font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
        >
          {who ? `Send as ${firstName(nameOf(who))}` : "Send"}
        </button>
        {busy && <p className="text-center text-sm text-muted">One at a time — wait for the last message to finish.</p>}
        {botLoaded && !online && <p className="text-center text-sm text-danger">The Pi is offline right now — try later.</p>}
      </div>

      {confirming && who && group && (
        <ConfirmDialog
          title={already ? "This message was already sent by someone else" : `Send to ${group.name} as ${nameOf(who)}?`}
          body={`${already ? `Someone sent as ${firstName(nameOf(who))} to ${already.groupName} ${alreadyMins} min ago. Send to ${group.name} anyway? ` : ""}This posts from ${firstName(nameOf(who))}'s real Signal account${items.length ? ` (with ${countLabel(items)})` : ""}.`}
          confirmLabel={already ? "Send anyway" : "Send"}
          onClose={() => setConfirming(false)}
          onConfirm={submit}
        />
      )}
    </div>
  );
}

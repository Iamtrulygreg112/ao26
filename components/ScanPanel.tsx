"use client";

import { useState, useSyncExternalStore } from "react";
import type { ChatMessageRow } from "@/lib/chatData";
import { MEMBERS } from "@/lib/config";

// "Who hasn't sent theirs?" — counts the messages tapped in scan mode and lists
// everyone without one. Purely local: no reads, no writes beyond this device's
// "not in this chat" list (localStorage, per chat).

const SKIP_EVENT = "ao26-scan-skip";
const skipKey = (chat: string) => `ao26_scan_skip:${chat}`;

function readSkip(chat: string): string {
  try {
    return localStorage.getItem(skipKey(chat)) ?? "[]";
  } catch {
    return "[]";
  }
}
function writeSkip(chat: string, ids: string[]) {
  try {
    localStorage.setItem(skipKey(chat), JSON.stringify(ids));
  } catch {
    // private mode: just not remembered
  }
  window.dispatchEvent(new Event(SKIP_EVENT));
}
function subscribeSkip(cb: () => void) {
  window.addEventListener(SKIP_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(SKIP_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}
function parseIds(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

type Props = {
  chatKey: string;
  selected: ChatMessageRow[];
  onClear: () => void;
  onDone: () => void;
};

export default function ScanPanel({ chatKey, selected, onClear, onDone }: Props) {
  const skipRaw = useSyncExternalStore(subscribeSkip, () => readSkip(chatKey), () => "[]");
  const skip = new Set(parseIds(skipRaw));
  const [open, setOpen] = useState(true);

  // Who sent what among the tapped messages.
  const byMember = new Map<string, number>();
  const others = new Map<string, number>(); // senders the bot couldn't map to a member
  for (const m of selected) {
    if (m.authorMemberId) byMember.set(m.authorMemberId, (byMember.get(m.authorMemberId) ?? 0) + 1);
    else others.set(m.authorName || "Unknown", (others.get(m.authorName || "Unknown") ?? 0) + 1);
  }
  const expected = MEMBERS.filter((x) => !skip.has(x.id));
  const missing = expected.filter((x) => !byMember.has(x.id));
  const doubled = MEMBERS.filter((x) => (byMember.get(x.id) ?? 0) > 1);
  const notHere = MEMBERS.filter((x) => skip.has(x.id));
  const people = byMember.size + others.size;

  const toggleSkip = (id: string) => writeSkip(chatKey, skip.has(id) ? [...skip].filter((x) => x !== id) : [...skip, id]);

  const n = selected.length;
  const chip = "inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition active:scale-[0.97]";

  return (
    <section className="shrink-0 border-t border-gold/40 bg-surface px-3 pb-3 pt-2" aria-live="polite">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="min-w-0 flex-1 text-left">
          <p className="text-sm font-semibold leading-snug">
            {n === 0 ? (
              "Tap each message to count it"
            ) : (
              <>
                {n} message{n === 1 ? "" : "s"} · {people} {people === 1 ? "person" : "people"}
                {missing.length > 0 ? <span className="text-gold"> · {missing.length} missing</span> : <span className="text-green-500"> · everyone ✓</span>}
              </>
            )}
          </p>
        </button>
        {n > 0 && (
          <button type="button" onClick={onClear} className="h-8 shrink-0 px-2 text-sm text-muted transition hover:text-text">
            Clear
          </button>
        )}
        <button type="button" onClick={onDone} className="h-8 shrink-0 rounded-full bg-gold px-3 text-sm font-semibold text-bg transition active:scale-[0.98]">
          Done
        </button>
      </div>

      {open && n > 0 && (
        <div className="mt-2 max-h-[38dvh] space-y-2.5 overflow-y-auto">
          {missing.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] uppercase tracking-widest text-muted">
                Missing ({missing.length}) <span className="normal-case tracking-normal">— tap anyone who isn&apos;t in this chat</span>
              </p>
              <div className="flex flex-wrap gap-1.5">
                {missing.map((x) => (
                  <button key={x.id} type="button" onClick={() => toggleSkip(x.id)} className={`${chip} border-gold/50 bg-gold/15 text-gold`}>
                    {x.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          {doubled.length > 0 && (
            <p className="text-xs text-muted">
              More than one: {doubled.map((x) => `${x.name} ×${byMember.get(x.id)}`).join(", ")}
            </p>
          )}
          {others.size > 0 && (
            <p className="text-xs text-muted">
              Not a pledge: {[...others].map(([name, c]) => (c > 1 ? `${name} ×${c}` : name)).join(", ")}
            </p>
          )}
          {notHere.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] uppercase tracking-widest text-muted">Not in this chat ({notHere.length}) — tap to count them again</p>
              <div className="flex flex-wrap gap-1.5">
                {notHere.map((x) => (
                  <button key={x.id} type="button" onClick={() => toggleSkip(x.id)} className={`${chip} border-border bg-surface2 text-muted line-through`}>
                    {x.name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

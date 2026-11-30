# Firestore read audit (site only)

Date: 2026-11-19. Scope: the Next.js site. The Pi bot is out of scope. There were no feature, layout or rules changes.

## How reads are taken now

- **`lib/live.ts`** runs every live read through a shared, ref-counted listener store. However many components ask for the same key, there is exactly **one** `onSnapshot`. It starts with the first consumer.
  - `keepAlive` keys stay open for the rest of the page load.
  - All other keys close when their last consumer unmounts.
  - Release is deferred one microtask. So React Strict Mode's mount, unmount, mount cycle, and a route change that hands a key from one page to the next, never tear a listener down and pay for it again.
- **`lib/readMeter.ts`** wraps every read the app makes: `meteredQuery`, `meteredDoc`, `meteredGetDocs` and `meteredGetDoc`. Nothing in `app/`, `components/` or `lib/` calls `onSnapshot`, `getDocs` or `getDoc` directly any more.
  - Listeners count the first snapshot's size (minimum 1), then `docChanges().length` for each later snapshot. One-shot reads count the docs returned (minimum 1).
  - Snapshots served from the cache are counted too, so the meter errs high.
  - In dev, the console prints `subscribed <collection>` and `unsubscribed <collection>`.
  - `window.__ao26Reads` exposes the counter for scripted checks.
  - Session `chase` sees a footer line: `reads this session: N (…)`. No one else sees anything.
- **`lib/firebase.ts`** uses `persistentLocalCache` with `persistentMultipleTabManager`. It falls back to the memory cache when there is no IndexedDB (server prerender) or when the browser refuses it. `includeMetadataChanges` is not used anywhere.

## Call sites

| # | File | Collection | Query shape | Kind | Mounted by | Initial docs | Before | After | Verdict |
|---|------|-----------|-------------|------|-----------|-------------|--------|-------|---------|
| 1 | lib/data.tsx | events | whole collection | listener | `(app)` layout (`DataProvider`) | ~3 | own `useEffect`; Strict Mode subscribed twice in dev | shared `keepAlive` key, one per page load | FIX |
| 2 | lib/data.tsx | assignments | whole collection | listener | `(app)` layout | ~1–50 | as #1 | as #1 | FIX |
| 3 | lib/data.tsx | work_entries | whole collection | listener | `(app)` layout | ~25+ | as #1 | as #1 | FIX |
| 4 | lib/signalData.tsx | signal_groups | whole collection | listener | was the `(app)` layout, so every page | ~11 | open all session on every phone. The Pi rewrites a group doc on **every message in any group** (1 read per message per open phone) | lazy shared key, held only by Chats, a thread and Send; closed elsewhere | FIX |
| 5 | lib/signalData.tsx | signal_meta/status | 1 doc | listener | was the `(app)` layout | 1 | open all session; 60 s heartbeat ≈ 60 reads/hour per open phone | lazy shared key, held only by `ReactSheet`, `LinkCard` and `BotStatus` | FIX |
| 6 | lib/linkData.tsx `useLinkedAccounts` | linked_accounts | whole collection | listener | People, Link, chat thread (each mounted its own) | 27 | new listener per page visit, paid again on every navigation | one shared `keepAlive` key | FIX |
| 7 | lib/linkData.tsx `useLinkedAccount` | linked_accounts/{id} | 1 doc | listener | Home, Link, `LinkCard` | 1 | separate doc listener | derived from #6, no extra listener | DELETE |
| 8 | lib/linkData.tsx `useLinkRequests` | link_requests | `where memberId ==` | listener | `LinkCard` (Home, Link) | member's requests | own listener per card | lazy shared key per member | FIX |
| 9 | lib/linkData.tsx `useLinkRequest` | link_requests/{id} | 1 doc | listener | `LinkCard` | 1 | duplicated a doc already in #8 | derived from #8 | DELETE |
| 10 | lib/chatData.tsx `useChat` | signal_messages / owner_messages | `where groupDocId ==`, `orderBy ts desc`, `limit 50` | listener | chat thread page | 50 | `getDocs(50)` **plus** a listener over the same 50 = **100 reads to open**; every "older" page was **another live listener** | **one** listener (`limit 50`), shared key, closed on leave. Messages that slide out of the 50 stay on screen | FIX |
| 11 | lib/chatData.tsx `loadOlder` | same | `startAfter(oldest)`, `limit 50` | **one-shot** `getDocs` | chat thread | 50/page | live listener per page | one-shot, appended to local state. Capped at 10 pages in total (500 messages); "That's the last 500 messages" line | FIX |
| 12 | lib/chatData.tsx `useLikeRequestsFor` | like_requests | `where messageId ==` | listener | `ReactSheet`, only while open | a few | own listener | lazy shared key, closed when the sheet closes | FIX (see note D) |
| 13 | lib/drillData.tsx `useDrillScores` | drill_scores | whole collection | listener | Home card, `/drill/board`, **and `/drill`** | ~16–29 | new listener on every page visit | one shared `keepAlive` key (lazy: the first of Home/board starts it) | FIX |
| 14 | app/(app)/drill/page.tsx | drill_scores/{me} | 1 doc | one-shot `getDoc` | `/drill` | 1 | `/drill` held the whole-collection listener just to compare bests | `myDrillDoc()`: reuses #13 if loaded, else **one** `getDoc` per session. Kept current in memory after each write; writes handled in order | FIX |
| 15 | lib/sendData.tsx | scheduled_sends | `orderBy sendAt desc`, `limit` | listener | `/send` (owner gate: PIN `chase` + Google admin) | ≤30 | `limit(100)` | `limit(30)` | FIX |
| 16 | lib/adminWrites.ts | scheduled_sends/{id}/photos | subcollection | one-shot `getDocs` | "Load photos" and delete, owner only | photos | never subscribed | unchanged, metered | KEEP |
| 17 | lib/writes.ts `deleteEvent` | assignments, work_entries | `where eventId ==` | one-shot `getDocs` | delete-event button | few | — | metered. Kept: the cascade must delete what is on the **server**, and a lagging snapshot would leave orphans | KEEP |
| 18 | lib/writes.ts `addWorkEntry` / `addWorkEntries` | events/{id} | 1 doc | one-shot `getDoc` | "log work" buttons | 1 | — | metered. Kept as a server-side existence and date guard (1 read per button press) | KEEP |
| 19 | lib/pin.ts | pins/{id} | 1 doc | one-shot `getDoc` | login | 1 | — | metered | KEEP |
| 20 | lib/adminAuth.tsx | (Firebase Auth) | — | — | owner gates | 0 | — | no Firestore reads | KEEP |

### Notes and departures from the brief

- **A. Layout providers.** `events`/`assignments`/`work_entries`, `linked_accounts` and `drill_scores` are session-long single listeners, as asked. `signal_groups` and `signal_meta/status` are **not** held for the whole app, because each gets constant writes from the Pi:
  - Status is a 60 s heartbeat: 28 phones × 5 h ≈ **8,400 reads/evening** for a dot that only 3 components show.
  - Every message in any group rewrites a `signal_groups` doc.

  Both are still exactly one shared listener while any screen that shows them is mounted, and they hand off between Chats, a thread and Send without re-subscribing.
- **B.** There was no global `signal_messages` listener in this codebase (`useSignalData` only held groups and status). The only `signal_messages` reads are #10 and #11. The Home and People pages read no messages.
- **C.** The thread listener's key is `collection:groupDocId`. Strict Mode and quick re-renders reuse it, and leaving closes it. Coming back costs one page again (50, less when the persistent cache can resume).
- **D.** `like_requests` stays scoped to `where messageId ==` with no `status in [...]` filter and no `limit(30)`, which departs from the brief:
  - Adding them would need a new composite index (a console click).
  - It would also hide the sheet's "Failed · reason" and "Skipped · reason" lines, which is a behavior change.
  - A message has at most a few dozen requests, one per person asked.

  The "{n} queued" tags, the pending-bubble flow and the Composer/`send_requests` don't exist in this codebase, so there is nothing to add for them. No app-level `like_requests` listener was added, because nothing would consume it.
- **E.** `owner_chats` and `signal_meta/owner` don't exist here. `owner_messages` is read only by an owner thread, behind the PIN `chase` + Google-admin gate. `scheduled_sends` is read only inside the `/send` gate.
- **F.** The drill HTML's mastery post throttle went from 5 s to **10 s**, the only HTML change. Bests are compared against the in-memory doc (#14).
- **H.** No polling and no refetch loops. Every `setInterval`/`setTimeout` is pure UI: clocks in `LinkCard`, `ReactSheet`, `BotStatus` and `/send`, toasts, the PIN shake, and the PIN retry delay. None of them read.

## Verification

| Check | Result |
|-------|--------|
| `npm run build` | clean (also `tsc --noEmit` and `eslint app components lib`: 0 problems) |
| Fresh cold load as Alex (new browser profile, empty cache, dev server with Strict Mode), walking Home → Chats → open chat → react sheet → back → reopen same chat → People → Events → Standings → Drill → Link → Home | **263 reads** in total (target < 400). Breakdown: events 3, assignments 1, work_entries 25, linked_accounts 27, drill_scores 16, signal_groups 11, signal_meta/status 5, signal_messages 154 (50 open + 50 reopen + 50 one "load older" page that scrolling to the top triggered + 4 live changes), like_requests 4, link_requests 17 |
| Reopening the same chat | +54 (one page of 50 plus 4 live changes); target ≤ 50 new page reads |
| People, Events, Standings and Drill after Home | **0** additional reads |
| `subscribed <collection>` once per mount | yes: each shared collection logged once per page load across all navigation, with Strict Mode's double mount absorbed (full log below) |
| Requests touching `owner_messages`, `scheduled_sends`, `owner_chats` or `signal_meta/owner` as a non-owner | **0** across the whole walk |
| Chat left open 5 minutes | see "Idle chat" below |
| Firebase console daily reads after a full evening | **for Chase to fill in** after the next evening with the class online. Before: the free 50k/day limit was exceeded three days running |

Listener log from the walk (dev):

```
load: subscribed events / assignments / work_entries / linked_accounts / drill_scores
chats: subscribed signal_meta/status, signal_groups
open chat: subscribed signal_messages; unsubscribed signal_meta/status
react sheet: subscribed signal_meta/status, like_requests; (close) unsubscribed both
back: subscribed signal_meta/status; unsubscribed signal_messages
reopen chat: subscribed signal_messages; unsubscribed signal_meta/status
people: unsubscribed signal_groups, signal_messages
link: subscribed link_requests, signal_meta/status
home again: unsubscribed link_requests, signal_meta/status
```

### Idle chat

A cold session as Alex opened the most recent chat, then sat idle for 5 minutes (117 reads at the start, including the 50 to open the chat):

| Minute | Reads since the chat opened |
|-----|-----|
| +1 | 0 |
| +2 | 1 (a `signal_groups` update) |
| +3 to +5 | 1 |

`signal_messages` didn't grow, because nobody reacted in that group during the window. With the single 50-doc listener, each reaction or message should cost 1 read per open phone. **Not yet observed live:** reads during real reactions still need checking with the owner footer while the group is active.

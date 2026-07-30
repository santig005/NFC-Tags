# Project status

**Updated:** 2026-07-29
**Branch:** `main`. Everything below is merged.
**Tests:** 380 passing — core 164, schemas 38, client 29, api 149. `pnpm typecheck` and `pnpm build` clean.

Read [research.md](./research.md) for what NFC can and cannot do,
[design.md](./design.md) for the domain model and engine, and
[architecture.md](./architecture.md) for what runs where and who notifies whom.
This file is the shortest path back into the work.

---

## 1. What exists

### `packages/core` — pure domain engine

No I/O, no ambient clock, no dependencies. `now` is always a parameter.

| Module | Responsibility |
|---|---|
| `time.ts` | Timezone maths on `Intl` alone; DST-correct; `resolveLocalDate` honours a day boundary |
| `windows/generate.ts` | Turns a schedule into the day's or period's windows |
| `apply/applyEvent.ts` | What a tap means: cascade, partial fills, idempotency, debounce, backfill |
| `progress.ts` | `behind_by` and daily totals |
| `summary.ts` | What a week means against the week before it |
| `quota.ts` | Slack-based pacing for period goals |
| `reminders.ts` | Whether to interrupt someone right now |
| `achievements.ts` | What this moment is worth acknowledging |
| `message.ts` | The sentence every client displays verbatim |

### `packages/schemas` — shared contracts

zod 4. Profile seeds, API request/response shapes, and `compat.ts`, which asserts
at compile time that the schemas and the engine still agree. A generated
`profile.schema.json` is committed for editor validation.

### `packages/client` — shared client transport

No platform API, no ambient clock, no global `fetch`. Everything a client needs
that is not UI: `ApiClient`, `EventQueue` (store-then-send, backoff, batch
drain) and the `QueueStorage` port that Room will implement on Android.

Verified two ways: unit tests against a fake server, and a scripted run of the
real queue against a real running API — which is what proves the fake is
faithful.

### `apps/api` — Hono + SQLite (Drizzle)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness |
| `POST` | `/v1/events` | The critical endpoint: a tap becomes state |
| `POST` | `/v1/events/batch` | Offline queue drain, entries independent |
| `GET` | `/v1/today` | Dashboard |
| `GET` | `/v1/habits` | Current configuration |
| `PATCH` | `/v1/habits/:key` | Edit a goal |
| `GET` | `/v1/calendar` | Day-by-day history, streaks, completion rate |
| `GET` | `/v1/summary` | A week per habit against the week before, and what needs attention |
| `GET` `POST` | `/v1/tags` | List, and mint an id ready to write |
| `POST` `DELETE` | `/v1/tags/:id/bind` | Assign or retire a sticker. Rebinding reassigns |
| `GET` `POST` | `/v1/devices` | List, and add a device. Token returned once |
| `PATCH` | `/v1/devices/me` | Where the push token lands |
| `POST` | `/v1/windows/:id/skip` | "Not today" — does not break the streak |
| `GET` | `/t/:tag_id` | Web landing. Renders a page; **never logs** |
| `POST` | `/t/:tag_id/log` | What that page calls. Cookie auth |
| `GET` | `/pair?token=` | Device token → session cookie, once, by hand |

Plus a scheduler tick (`services/scheduler.ts`) that closes expired windows and
evaluates reminders, delivering them through Expo Push when `PUSH_TRANSPORT=expo`
and to the console otherwise. And `scripts/seed.ts`, which creates an account
from a profile file and prints the tag URLs to write, a device token, and the
pairing link to open on the phone.

### Habit types

`count` (hydration), `deadline` (wind-down, reading, tidying, journalling),
`fixed_times` (medication), `limit` (a ceiling — no coffee after 16:00),
`periodic` (bedsheets), `quota` (gym three times a week).

---

## 2. Decisions already made

These are load-bearing. Change them deliberately, not by accident.

1. **The tag is dumb.** It carries an opaque id; all meaning is server-side. A
   sticker is reassignable without rewriting the chip, and a cloned tag is
   worthless without a device token.
2. **Nothing personal in the code.** Everything personal lives in `_private/`
   (gitignored) or `profiles/*.json`. The repo is publishable as-is.
3. **The core is pure.** No I/O, no `Date.now()`. Tests freeze time rather than
   arranging to run at the right hour.
4. **Surplus cascades forward.** Getting ahead must never read as falling
   behind. This is the single most important rule in the engine.
5. **At most one reminder per habit per evaluation.** A scheduler that was down
   must not come back and fire five notifications.
6. **Silence is a feature.** Quiet hours, per-window and per-day caps,
   auto-muting after repeated ignores, and going quiet when a period is
   arithmetically out of reach.
7. **Deduplication applies to hardware taps only.** Deliberate repeat entries
   are never swallowed. Idempotency by `client_event_id` applies to everything.
8. **Windows are materialised, never derived on read**, and lazily on first
   touch so the API is correct even when the scheduler is down.
9. **Only the current day or period is rebuilt on an edit.** History is
   immutable; a streak can never be retroactively destroyed or invented.
10. **A streak is counted in the habit's own unit** — days for everything except
    `quota`, which counts periods. See design §2.7.
11. **Recognition is real, not gamified.** No XP, levels or currency — the user
    explicitly rejected those. Streaks, personal bests, goals met, comebacks.
12. **Timestamps are epoch-millisecond integers** everywhere, which is what the
    engine speaks and ports to Postgres `bigint` unchanged.

---

## 3. Known gaps

| Gap | Notes |
|---|---|
| **Push has nothing to push to yet** | Expo Push is implemented (`PUSH_TRANSPORT=expo`) and tested, but a push token can only come from an installed app. Until the Android app exists, `console` is the only transport with anything to say. |
| **No push receipts** | Expo reports some delivery failures only via `getReceipts`, ~15 min later. That needs a ticket id stored per reminder and a second job. Without it, tokens revoked in that particular way are never cleared. |
| **Landing has one account per browser** | Pairing swaps a device token for a cookie, which is right for phase 1 and one person. Shared tags (§1.9) need a way to pick which account a tap belongs to. |
| **No mobile app** | The transport exists in `packages/client`; what is missing is the platform shell — `TapActivity`, a spool-backed handoff into a SQLite `QueueStorage`, `WorkManager`, notification actions, UI. See [architecture.md](./architecture.md) §8. |
| **No way to undo a record** | An accidental tap is a single, perfectly legitimate event: `dedupe_seconds` only absorbs an immediate re-tap, and `skip` marks a window rather than removing a value. Nothing in the API deletes or reverses an event. The audit trail for it was deliberately stored — `events.allocations` exists "for debugging and undo" — but the endpoint was never written. Needs a `voided_at` column, a reversal of the allocations and a recompute of the affected `local_date`. **Phase 2 is what makes this urgent:** today the browser's confirmation prompt makes an accidental log nearly impossible, and the instant tap removes that prompt. |
| **Calendar shape for quotas** | A weekly habit shows its window on the period's first day and `none` for the other six. Streaks now count periods, so the numbers are right, but a heatmap drawn cell-per-day will still look sparse. Decide the rendering at the client. |
| **Snooze not built** | `POST /v1/windows/:id/snooze` is designed but needs a `snoozed_until` column and a check in the reminder engine. `skip` covers the escape hatch; snooze is the softer version of it. |
| **No habit creation or archiving over the API** | `PATCH` edits one and the profile seed creates them, but `POST /v1/habits` does not exist, so a new habit still means editing a file and reseeding. Archiving is not exposed either: the `archived_at` column is there and is the right model — a habit is never hard-deleted, because that would break its history — but `PATCH` only toggles `active`. |
| **Pluralisation** | Messages read "0 dose of 1 dose". Cosmetic, but it appears in notifications. |
| **SQLite, not Postgres** | Deliberate, to start without infrastructure. All SQL is in the service layer and instants are integers, so the move is a schema swap. |

---

## 4. What comes next

In the order that maximises what the user can actually feel:

1. **Undo a record.** Small, and a prerequisite rather than a follow-up: the
   instant tap is what makes an accidental log easy, so the escape hatch has to
   exist before the thing that needs it ships. See §3.
2. **Android app.** Where the tap becomes truly frictionless. The transport is
   already built and tested in `packages/client`, so what remains is genuinely
   platform work: an invisible `TapActivity` on an `NDEF_DISCOVERED` filter, the
   spool handoff and a SQLite `QueueStorage`, `WorkManager` to call `drain()`,
   notifications with action buttons, tag writing, dashboard, manual entry and a
   widget. [architecture.md](./architecture.md) §8 fixes the seam and §8.1 the
   drain triggers.

   **The emulator has no NFC.** The tag dispatch itself can only be verified on
   a physical phone, which is the argument for keeping the native layer thin:
   read the intent, pull the `tag_id`, hand it to the queue.

   It also means the first thing to build is a stopwatch, not a feature. The
   whole phase rests on an unverified premise — that a plain Kotlin activity runs
   without booting the JS runtime — and only a physical device can settle it.
3. **Deliver the weekly summary.** The verdict is built, and so is the push
   transport; what is missing is the job that decides a week has closed and
   sends it. A digest nobody receives is not a signal.
4. **iOS.** No tag rewriting needed — Shortcuts matches on the chip UID and
   ignores NDEF content, so the same stickers work. App Intents plus a setup
   guide, because each tag needs a manually created automation on iPhone.

---

## 5. Conventions

- **Docs and code in English**, general and free of personal detail. Anything
  personal goes in `_private/` (gitignored).
- **Comments explain why**, not what. Sparse but substantive.
- **One commit per feature**, message body explaining the reasoning, ending with
  the `Co-Authored-By` trailer.
- **Tests** use a frozen clock and, for the API, an in-memory database driven
  through `createHarness` in `apps/api/test/helpers.ts`.
- **Run `pnpm build`, not just `pnpm typecheck`.** Development resolves
  workspace packages straight to their sources through `paths`; the build
  deliberately empties those and resolves through `node_modules` instead. A
  package importing something it never declared as a dependency passes
  typecheck and fails the build.
- **Drizzle's synchronous API** (`.all()`, `.get()`, `.run()`); all SQL stays in
  the service layer.
- After changing zod definitions, regenerate the JSON Schema:
  `pnpm --filter @nfc-tags/schemas emit:json-schema`.

---

## 6. Running it

```bash
pnpm install
cp profiles/example.json profiles/mine.json     # edit; gitignored
cd apps/api && cp .env.example .env             # set PUBLIC_URL if not localhost
pnpm seed ../../profiles/mine.json "My phone"   # prints tag URLs, token, pair link
pnpm dev
```

Then, once, to use real stickers:

1. Write each printed `.../t/<tag id>` URL to a sticker as a single NDEF URI
   record (NFC Tools does this).
2. Open the printed `/pair?token=…` link on the phone that will be tapping. It
   sets the session cookie and redirects.
3. Tap a sticker. The browser prompt opens the page, the page logs, and the
   progress it shows is the same sentence every other client will display.

The phone has to reach `PUBLIC_URL`, so a laptop on the same Wi-Fi means its LAN
address, and anything beyond that means a real host. Note that the cookie only
gets its `Secure` flag over TLS.

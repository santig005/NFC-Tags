# Project status

**Updated:** 2026-07-28
**Branch:** `fix/quota-streaks`, cut from `main`. The `feat/core-engine` work is
merged and pushed: `main` and `origin/main` are level with it.
**Tests:** 277 passing — core 146, schemas 38, api 93. `pnpm typecheck` clean.

Read [research.md](./research.md) for what NFC can and cannot do, and
[design.md](./design.md) for the domain model and engine. This file is the
shortest path back into the work.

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
| `quota.ts` | Slack-based pacing for period goals |
| `reminders.ts` | Whether to interrupt someone right now |
| `achievements.ts` | What this moment is worth acknowledging |
| `message.ts` | The sentence every client displays verbatim |

### `packages/schemas` — shared contracts

zod 4. Profile seeds, API request/response shapes, and `compat.ts`, which asserts
at compile time that the schemas and the engine still agree. A generated
`profile.schema.json` is committed for editor validation.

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
| `GET` | `/t/:tag_id` | Web landing. Renders a page; **never logs** |
| `POST` | `/t/:tag_id/log` | What that page calls. Cookie auth |
| `GET` | `/pair?token=` | Device token → session cookie, once, by hand |

Plus a scheduler tick (`services/scheduler.ts`) that closes expired windows and
evaluates reminders, and `scripts/seed.ts`, which creates an account from a
profile file and prints the tag URLs to write, a device token, and the pairing
link to open on the phone.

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
| **Push delivery is a stub** | `notifications/delivery.ts` logs to console. The decision to interrupt is complete and tested; swapping in Expo Push touches one file. |
| **Landing has one account per browser** | Pairing swaps a device token for a cookie, which is right for phase 1 and one person. Shared tags (§1.9) need a way to pick which account a tap belongs to. |
| **No mobile app** | Android first: an invisible `TapActivity` on an `NDEF_DISCOVERED` intent filter, offline queue, notification action buttons. |
| **Calendar shape for quotas** | A weekly habit shows its window on the period's first day and `none` for the other six. Streaks now count periods, so the numbers are right, but a heatmap drawn cell-per-day will still look sparse. Decide the rendering at the client. |
| **Pluralisation** | Messages read "0 dose of 1 dose". Cosmetic, but it appears in notifications. |
| **SQLite, not Postgres** | Deliberate, to start without infrastructure. All SQL is in the service layer and instants are integers, so the move is a schema swap. |
| **`.claude/settings.json` untracked** | Contains a machine-specific absolute path. |
| **Branch unmerged** | `fix/quota-streaks` → `main` when ready. |

---

## 4. What comes next

In the order that maximises what the user can actually feel:

1. **Weekly digest.** A summary per habit at the end of the week. Habits get
   abandoned without anyone noticing, and no individual notification shows that.
   This turns data that already exists into the one signal that says whether the
   system is working. Deliberately sequenced *after* the landing: it aggregates a
   week of history, and until stickers are in use there is no history to
   aggregate.
2. **Android app.** Where the tap becomes truly frictionless. Invisible
   activity, Room-backed offline queue with `WorkManager` sync, local
   notifications with action buttons that log from the shade, tag writing, the
   dashboard, manual entry and a home screen widget.
3. **Real push.** Expo Push over FCM, replacing the console transport.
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

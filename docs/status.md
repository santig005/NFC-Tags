# Project status

**Updated:** 2026-08-16
**Branch:** `goals-that-evolve`, **not merged** — it is a long way ahead of
`main` and most of what follows describes it rather than `main`.
**Tests:** 765 passing — core 202, schemas 47, client 55, api 225, mobile 236.
`pnpm typecheck` and `pnpm build` clean. There is no CI, no linter and no
formatter: every gate in this file is run by hand.

Read [research.md](./research.md) for what NFC can and cannot do,
[design.md](./design.md) for the domain model and engine, and
[architecture.md](./architecture.md) for what runs where and who notifies whom.
This file is the shortest path back into the work.

**The largest decision on the table is
[retiring-the-server.md](./retiring-the-server.md)** (accepted 2026-08-16,
unbuilt): the server keeps no domain state, reminders become local, and the
export becomes a backup. It supersedes the hybrid premise running through
`moving-the-engine.md` and amends §1 and §3 below.

Three audits ran on 2026-08-16, against the tree and a live database rather than
against these documents. They are the current backlog, and they are deliberately
separate piles:

- [what-two-engines-cost.md](./what-two-engines-cost.md) — data, sync and the
  server. Most of it is resolved by the deletion; each finding is marked
  **DIES**, **SURVIVES**, **PROMOTED** or **FIXED**.
- [what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md) —
  `packages/core`, which the deletion keeps. Includes the DST contradiction,
  verified by execution at last.
- [what-the-app-looks-like.md](./what-the-app-looks-like.md) — the interface.
  Untouched by any of the above, largest by count, and not yet started.

Earlier pass: [ui-flow-findings.md](./ui-flow-findings.md).

**That decision is settled: the phone is the engine.**
[where-the-engine-runs.md](./where-the-engine-runs.md) asked whether the server
should stay authoritative or the phone should become the engine, and carries the
hardware measurements that answered it; it was accepted on 2026-08-03.
[moving-the-engine.md](./moving-the-engine.md) is how it gets done, in phases.
What the chip carries is downstream of it, and it is deliberately the last phase,
so the remaining stickers should still not be written yet.

Two designs are accepted and unbuilt, and they are the current work:
[editing-a-past-day.md](./editing-a-past-day.md) (in flight — core, schemas and
the API have landed; `packages/client` is mid-change) and
[goals-that-evolve.md](./goals-that-evolve.md), which supersedes
moving-the-engine §3.4 and carries a live bug in §0.3: **a goal edit does not
take effect on the phone at all**, because `rebuildDay` reuses the window rows
today was already materialised with.

---

## 1. What exists

### `packages/core` — pure domain engine

No I/O, no ambient clock, no dependencies. `now` is always a parameter.

| Module | Responsibility |
|---|---|
| `time.ts` | Timezone maths on `Intl` alone; DST-correct; `resolveLocalDate` honours a day boundary |
| `windows/generate.ts` | Turns a schedule into the day's or period's windows |
| `apply/applyEvent.ts` | What a tap means: cascade, partial fills, idempotency, debounce, backfill |
| `progress.ts` | `behind_by` from the windows, `done` from what was actually logged |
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
| `POST` | `/v1/events/:client_event_id/void` | Undo. Reverses the entry's effect and keeps the row. Keyed on the client's own id, so an entry logged offline can be undone without a server id |
| `GET` | `/v1/events` | A day's entries, most recent first. `?date=` `?habit=`. What `today` cannot answer: an aggregate has no tap in it to remove |
| `GET` | `/v1/today` | Dashboard |
| `GET` | `/v1/habits` | Current configuration |
| `POST` | `/v1/habits` | Create one. Same definition the profile seed uses |
| `PATCH` | `/v1/habits/:key` | Edit a goal |
| `DELETE` | `/v1/habits/:key` | Archive. Never a hard delete — its history is days that happened |
| `POST` | `/v1/habits/:key/restore` | Un-archive, so archiving is not a one-way door |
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
and to the console otherwise. Plus `scripts/pair.ts`, which issues a device token
for an account that already exists — the way back in when the only token was lost,
since tokens are stored hashed and printed once. And `scripts/seed.ts`, which
creates an account from a profile file and prints the tag URLs to write, a device
token, and the
pairing link to open on the phone.

### `apps/mobile` — Expo dev client: an app, a tap that arrives, and a stopwatch

Three things, deliberately not merged.

**It is an app now.** Three tabs — Today, Stickers, Settings — plus a habit's own
screen stacked over the first. Today leads with "4 of 8 done", orders cards by
what needs attention, and collapses what is finished; every open card logs an
entry with the amount already filled in, through the same queue a tap uses. A
habit's screen lists the day's entries with an × on each, which is where undo
finally has a surface. Stickers lists each tag's id and URL ready to copy, and
says when each was last tapped rather than offering a checkbox that starts lying
when it is ticked ahead of time.

The day is drawn as a **strip** rather than a bar: windows positioned by the
server's own instants, with a marker for now. That is the shape the engine has
always had, and a percentage discards the two useful facts — which window was
missed, and how much day is left. It needed `GET /v1/today` to carry the windows,
which it now does.

No navigation library, by decision: `react-navigation` brings two native
dependencies, and each one costs a `prebuild`, a Gradle build and another startup
`ContentProvider` on the path the tap is measured against.

The last `/v1/today` is cached locally and shown with the time it arrived,
because the server is a laptop on the same Wi-Fi and unreachable is this app's
normal state rather than its failure mode.

**The tap path is real.** `TapActivity` captures a tap into a spool file, and JS
now owns everything after that: `ingest.ts` turns each file into a queue row,
`queueStorage.ts` is `QueueStorage` on SQLite, and `sync.ts` assembles them with
`ApiClient` and `EventQueue` from `packages/client`. Sync runs on mount and
whenever the app returns to the foreground — the half of the `WorkManager`
staging decision that needs no native code. The server address and device token
are typed in and stored locally rather than baked into the build, because the
server is a laptop on DHCP and a token is a secret.

The ordering is the safety argument and it is tested: **append, then delete.**
Crashing in between re-ingests the file, which is harmless because the id was
generated at the tap and `append` keeps the first write.

Verified end to end on a Pixel 9a on 2026-08-02: a tap captured into the spool
became a queue row, reached the server, and came back as the server's own
sentence — *"1.5 L of 2.5 L · on track"* — displayed verbatim. The queue and the
settings survive reinstalling the APK.

**The tap confirms itself locally.** `TapFeedback` vibrates and posts a
notification the system owns, replacing a toast that the tap process was the
wrong owner for — it calls `finish()` immediately and was exactly the candidate
to be reaped before the system called back to draw it. The notification names the
habit, not "Recorded", because `TapLabels` reads a cache of `tag id → label` that
JS refreshes after every sync. That cache is the spool's mirror image: JS writes,
Kotlin reads, atomic rename, no database on the tap's critical path. Being stale
is cosmetic by construction — a tap sends the tag id, never a label or an amount,
so the server resolves what it means when it applies it.

**Sending no longer needs the app opened.** `expo-background-task` is
`WorkManager` underneath, so stage one of §8.1 costs no native code. Android's
floor is 15 minutes and it treats that as a suggestion, which is the honest shape
of the promise: the buzz is immediate, the server finding out is eventual.

**The stopwatch has answered its question and stays anyway.** Measured on a Pixel
9a on 2026-08-02: `Application.onCreate` costs 31 ms cold and the whole perceived
tap 109 ms against a 300 ms budget, so branch 1 of
[architecture.md](./architecture.md) §8.2 — the shared process — wins and
`android:process=":tap"` is not needed. It stays because the question comes back
every time the startup path changes, and it now lives in *Settings →
Diagnostics* rather than on the front page. See
[apps/mobile/README.md](../apps/mobile/README.md) for the protocol.

The queue's SQL runs against a real SQLite in Node under vitest — `expo-sqlite`
needs a device, SQLite does not, and a fake backed by a `Map` would pass while
`ORDER BY` sorted on the wrong column.

Two things it already settled, both of which were open questions:

- **Metro resolves `packages/client` unchanged.** Pure ESM, consumed from
  `dist`, through a pnpm symlink, with no resolver configuration beyond
  `watchFolders` and `nodeModulesPaths`. It turns out to be a smaller question
  than it looked: the package imports `core` and `schemas` for *types only*, so
  the bundler never has to resolve them at all.
- **The build has to run before the bundler**, since Metro reads `dist`. Wired
  into the app's own scripts rather than left to memory.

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
9. ~~**Only the current day or period is rebuilt on an edit.** History is
   immutable; a streak can never be retroactively destroyed or invented.~~
   **Superseded.** [moving-the-engine.md](./moving-the-engine.md) §3.1 replaced
   the first half: the *log* is immutable and append-only, and windows, statuses
   and streaks are pure functions of it. [goals-that-evolve.md](./goals-that-evolve.md)
   §2.5 replaces the second: a habit's goal is versioned by `effective_from`, so
   a deliberate retroactive edit **may** change a streak — and states the count
   it will change before it commits. What is forbidden is surprise, not change.
10. **A streak is counted in the habit's own unit** — days for everything except
    `quota`, which counts periods. See design §2.7.
11. **Recognition is real, not gamified.** No XP, levels or currency — the user
    explicitly rejected those. Streaks, personal bests, goals met, comebacks.
12. **Timestamps are epoch-millisecond integers** everywhere, which is what the
    engine speaks and ports to Postgres `bigint` unchanged.
13. **Windows are the plan; events are the record.** A window fills to what was
    planned for it and no further, so `behind_by` is measured from windows and
    `done` is measured from the entries. Going past a goal counts, and nothing
    is ever recorded and then left out of a total — the one failure with nothing
    on screen to surface it. `services/logged.ts` is the single source of that
    number, so a tap's reply, the dashboard, the calendar, an undo and a goal
    edit cannot drift apart.

---

## 3. Known gaps

| Gap | Notes |
|---|---|
| **Push has nothing to push to yet** | Expo Push is implemented (`PUSH_TRANSPORT=expo`) and tested, but a push token can only come from an installed app. Until the Android app exists, `console` is the only transport with anything to say. |
| **No push receipts** | Expo reports some delivery failures only via `getReceipts`, ~15 min later. That needs a ticket id stored per reminder and a second job. Without it, tokens revoked in that particular way are never cleared. |
| **Landing has one account per browser** | Pairing swaps a device token for a cookie, which is right for phase 1 and one person. Shared tags (§1.9) need a way to pick which account a tap belongs to. |
| **A URL on the chip costs two taps, permanently** | Confirmed on hardware. Android's `NfcDispatcher` logs `matched Web link - prompting user` and shows a confirmation, *even with our app installed and matching the URI exactly* — every browser also declares `NDEF_DISCOVERED` for `http`, so the app is never the only match. One tap requires a chip that does not carry a web URL (an AAR, a custom scheme, a custom MIME type), which means the stickers have to be rewritten and the app, not the browser, has to be what logs. See [research.md](./research.md) §3. **Do not write the remaining stickers until this is decided.** |
| **A tap can take 15 minutes to reach the server** | Stage one is done — on mount, on foreground, and a periodic background task. Android will not schedule that task more often than every 15 minutes and defers it on a dozing phone. Closing the gap needs a one-off expedited job fired from the tap, which needs a native module with `HeadlessJsTaskService`. §8.1 has what the delay costs: until the tap lands, the server believes it did not happen, and a reminder can scold the user for something already done. |
| **The notification never gains the server's sentence** | It says "Water recorded" at tap time and stays that way; the real number only appears on the app's screen. Rewriting it after a drain means posting from JS, which means `expo-notifications` — and that brings startup `ContentProvider`s onto the path being measured. Worth doing when push reminders arrive, since that dependency is coming anyway. |
| **The tag origin and the cleartext exception are the same value** | `plugins/withTapHarness.js` derives the HTTP-in-the-clear exception from `NFC_TAGS_TAP_ORIGIN`, which is the origin on the *chip*. They coincide today. The day the chip carries a domain and the server is still a laptop on `http`, the exception disappears and a release build silently stops reaching the server — the exact failure the README already documents an afternoon lost to. Separate them before adopting a domain. |
| **One intent filter, one origin** | The filter is baked into the manifest at `prebuild`, and Android matches it as a string. Stickers written with one origin stop reaching the app the moment a build declares another, so a migration to a domain has to emit both. |
| **Calendar shape for quotas** | A weekly habit shows its window on the period's first day and `none` for the other six. Streaks now count periods, so the numbers are right, but a heatmap drawn cell-per-day will still look sparse. Decide the rendering at the client. |
| **A quota created mid-period has no window for that period at all** | `rebuildDay`'s creation guard refuses to materialise a window date earlier than the habit's creation date, which is right for a day and wrong for a period: a quota's window is filed under the period's *first* day, so a gym habit created on a Wednesday has no window, no progress and no nudges until the following Monday. Found while merging the reminder rule sets, where it is the reason the phone's quota test has to pre-date its own period. |
| **`max_per_day` starts its allowance again on every replan** | The plan applies the cap to its own front (`planReminders`) because nothing will be awake to count as they fire, and it never registers an instant that has passed. So a habit capped at two nudges gets two more every time the day is replanned after some have fired — an app opened three times in an afternoon can be nudged six times. Counting honestly needs to know how many fired today, which means replaying the day's window states against the log the way `lastQuotaNudge` replays a period. Pre-existing; it became visible when the two rule sets were merged and the cap was written down as one rule counted two ways. |
| **`auto_mute_after_ignored` is computed and never fed** | The merged rule set honours an `ignoredStreak`, and the phone passes none, because it has no record of which nudges produced an event. No habit configures the field today. See what-the-engine-gets-wrong §2.4. |
| **Snooze not built** | `POST /v1/windows/:id/snooze` is designed but needs a `snoozed_until` column and a check in the reminder engine. `skip` covers the escape hatch; snooze is the softer version of it. |
| **The seed still only creates accounts** | `seedProfile` always mints a new user, so it cannot add to an existing one. That no longer matters for habits, which `POST /v1/habits` covers, but importing a whole profile into a live account is still not a thing. |
| **Backfill does not honour `occurred_at`** | `design.md` §4.1 says a past entry is assigned to the window where `opens_at <= occurred_at < due_at`. It is not implemented: `allocate` fills windows in index order and reads `occurred_at` only to stamp `satisfied_at`. Indistinguishable for a normal tap, and wrong for "I did this at 3pm". Fixing it changes cascade semantics, so it needs a decision rather than a patch. |
| **`toInstant` disagrees with its own contract on DST days** | `time.ts` §"Resolves a wall-clock date and time" promises that a nonexistent time shifts *forward* past the spring-forward gap and that an ambiguous time resolves to the *first* occurrence. Measured, it does the opposite of both: `toInstant('2026-03-29','02:30','Europe/Madrid')` returns 01:30 local — an hour earlier, and colliding with the real 01:30 — and the repeated autumn hour resolves to the second occurrence. Harmless in a zone without DST, wrong anywhere else, and identical whether the engine runs on the server or the phone. |
| **SQLite, not Postgres** | Deliberate, to start without infrastructure. All SQL is in the service layer and instants are integers, so the move is a schema swap. |

---

## 4. What comes next

In the order that maximises what the user can actually feel:

1. **Decide what the chip carries, then write the remaining stickers.** The
   two-tap confirmation on a web URL is the biggest thing standing between the
   design and what it promised, and the host on the chip is the one decision here
   that is expensive to undo. Two things follow from it and neither is hard:
   the plugin should emit an intent filter per origin, so adopting a domain does
   not orphan the stickers already written; and the cleartext exception it derives
   must stop being derived from the *tag* origin, or the day the chip says `https`
   and the server still says `http`, a release build stops reaching the server in
   silence.

2. **Write a sticker from the app.** Copying a URL is one record; the AAR has to
   be the second, in that order, and getting it wrong fails silently. A button
   that writes both and verifies by reading back removes NFC Tools from the loop —
   `react-native-nfc-manager`, one native dependency, and the friction that left
   five of eight stickers unwritten disappears entirely.

3. **The rest of the app.** Notification action buttons, a widget, editing a goal
   from the phone, and the expedited drain that needs `HeadlessJsTaskService`.
   §8 fixes the seam and §8.1 the drain triggers.
4. **Deliver the weekly summary.** The verdict is built, and so is the push
   transport; what is missing is the job that decides a week has closed and
   sends it. A digest nobody receives is not a signal.
5. **iOS.** No tag rewriting needed — Shortcuts matches on the chip UID and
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
- **In `apps/mobile`, relative imports carry no extension** — the one place the
  repo departs from its own `./thing.js` convention. Metro does not substitute
  `.js` for `.ts`, so a specifier that satisfies `tsc` would fail to bundle.
- **`apps/mobile/android` is output.** The native sources live in `android-src/`
  and the manifest edits in `plugins/withTapHarness.js`, so `expo prebuild` can
  regenerate the project without losing the tap path. Re-run it after changing
  the tag host or the process branch.
- **`pnpm --filter @nfc-tags/mobile bundle:check` is the app's version of the
  build check**, and it is deliberately not part of `pnpm build`: it costs a full
  Metro bundle. Run it when touching the Metro config, a package's `exports`, or
  a dependency — that is the class of breakage `tsc` cannot see. It is not the
  whole check either: a release APK bundles from Gradle's working directory
  rather than from the app's, and pnpm makes anything resolved by name from a
  config file (a Babel preset, for one) sensitive to which directory that is.
  Declare those as direct dependencies even when a transitive copy exists.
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

**Store that pairing link somewhere durable.** The token behind it is stored only
as a hash and printed once. If it is lost, `pnpm pair "Some label"` issues another
for the same account without revoking the old ones — but only on the machine
holding the database.

The phone has to reach `PUBLIC_URL`, so a laptop on the same Wi-Fi means its LAN
address, and anything beyond that means a real host. A DHCP address is worth
pinning with a router reservation first: the host is written into the tag, so if it
changes every sticker has to be rewritten. Note that the cookie only
gets its `Secure` flag over TLS.

### The app

Needs `ANDROID_HOME` exported — it is not in the environment — and
`NFC_TAGS_TAP_ORIGIN` set to the origin the stickers carry — scheme included,
since an intent filter matches it exactly and a laptop on a LAN serves `http`
where the design says `https`. A mismatch sends the tap to the browser instead.

On Windows it also needs `NFC_TAGS_CXX_DIR` pointed at a very short path, because
CMake cannot place its object files under pnpm's virtual store — the README does
the arithmetic.

```bash
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
export NFC_TAGS_TAP_ORIGIN=<the PUBLIC_URL origin>
export NFC_TAGS_CXX_DIR=C:/cxx
pnpm --filter @nfc-tags/mobile prebuild
cd apps/mobile/android && ./gradlew assembleDebug   # and assembleRelease
```

The full protocol, including how to read the numbers and what the emulator can
and cannot prove, is in [apps/mobile/README.md](../apps/mobile/README.md).

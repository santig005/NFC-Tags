# Project status

**Updated:** 2026-09-02
**Branch:** `goals-that-evolve`, **merged into `main` on 2026-09-02** by
fast-forward, so the two are the same commit and this file describes both. Work
continues on the branch; `main` is where it lands.
**Tests:** 973 passing — core 235, schemas 47, client 61, api 225, mobile 405.
**`pnpm verify` is the gate**: build, typecheck, test, lint, and the boundary
check that holds `apps/api`'s imports of `@nfc-tags/core` to a falling budget. It
runs in CI and takes about a minute locally. `pnpm --filter @nfc-tags/mobile
bundle:check` is deliberately outside it — see §5.

Read [research.md](./research.md) for what NFC can and cannot do,
[design.md](./design.md) for the domain model and engine, and
[architecture.md](./architecture.md) for what runs where and who notifies whom.
This file is the shortest path back into the work.

**The largest decision on the table is
[retiring-the-server.md](./retiring-the-server.md)** (accepted 2026-08-16): the
server keeps no domain state, reminders become local, and the export becomes a
backup. It supersedes the hybrid premise running through `moving-the-engine.md`
and amends §1 and §3 below. **Its step 1 is done** — reminders are local, and the
two forked reminder rule sets are one — **and step 2, backup and restore, is
next and is what everything after it waits on.** §4 has the order.

Three audits ran on 2026-08-16, against the tree and a live database rather than
against these documents. They are the current backlog, and they are deliberately
separate piles:

- [what-two-engines-cost.md](./what-two-engines-cost.md) — data, sync and the
  server. Most of it is resolved by the deletion; each finding is marked
  **DIES**, **SURVIVES**, **PROMOTED** or **FIXED**.
- [what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md) —
  `packages/core`, which the deletion keeps. Includes the DST contradiction,
  verified by execution at last. Its reminder findings (§2.3, §2.4, §2.5) are
  **FIXED**; read the marks before fixing anything here too.
- [what-the-app-looks-like.md](./what-the-app-looks-like.md) — the interface.
  Untouched by any of the above and largest by count. **Steps 1 and 2 of its §6
  are done**, plus §1.9, §1.10 and §1.13; each fixed finding is marked in place.
  What is left needs decisions rather than time: §1.12 and §1.14 want a dialog
  primitive the app does not have, and §3.1/§3.3 are the token pass.

Earlier pass: [ui-flow-findings.md](./ui-flow-findings.md).

**That decision is settled: the phone is the engine.**
[where-the-engine-runs.md](./where-the-engine-runs.md) asked whether the server
should stay authoritative or the phone should become the engine, and carries the
hardware measurements that answered it; it was accepted on 2026-08-03.
[moving-the-engine.md](./moving-the-engine.md) is how it gets done, in phases.
What the chip carries turned out **not** to be downstream of any of it —
`TapActivity` never contacts the host, so the URL on a sticker is a routing token
and the server left the tap path the day the app could receive a dispatch
(retiring-the-server §6.1). The remaining stickers are still worth holding, but
for the reason in §3's two-tap row rather than because anything is waiting.

[editing-a-past-day.md](./editing-a-past-day.md) is in flight — core, schemas and
the API have landed; `packages/client` is mid-change.
[goals-that-evolve.md](./goals-that-evolve.md) supersedes moving-the-engine §3.4
and is built on the phone: `habit_versions` is the record of what was asked for,
and writing a version deletes the cached window rows from its effective date
forward, which is what closes its §0.3 — a goal edit used to have no effect at
all, because a rebuild reused the rows the day was already materialised with.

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

**It is an app now.** Four tabs — Today, History, Stickers, Settings — plus a
habit's own screen, a past day, the habit list and its form, and Diagnostics,
stacked over them. Today leads with "4 of 8 done", orders cards by what needs
attention, and collapses what is finished; every open card logs an entry with the
amount already filled in, through the same queue a tap uses. A habit's screen
lists the day's entries with an × on each, which is where undo finally has a
surface.

**A press is acknowledged and a write answers.** `components/Tappable.tsx` is the
app's only pressable — ripple, pressed state, and a hit slop by default rather
than opt-in — and a write's outcome carries its own tone into one snackbar above
the tab bar, which expires. Logging is durable-then-local-then-sent: the row is
stored, the day recomputed and the nudges replanned before any network is
touched, so the primary action no longer waits on a sleeping laptop. It also no
longer needs a server address at all; the phone is the writer.

The day is drawn as a **strip** rather than a bar: windows positioned by their
own instants, a marker for now, and a band from the deadline first missed to now
saying how long the day has been slipping. That is the shape the engine has
always had, and a percentage discards the three useful facts — which window was
missed, how much day is left, and what you should be at by now. The shortfall is
`behind_by` taken from the engine rather than derived again, so the picture and
the reminders cannot disagree.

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

**The phone does the reminding, and it is the only thing that does.** The plan is
made here — `reminders.ts` turns the day's windows into alarms and reconciles them
against what the system already holds, and `notifications.ts` is the one file that
knows a platform exists. Verified on hardware. Two things are worth knowing about
it. The rule set is now single: `evaluateReminders` and `planReminders` were one
decision forked in two and the phone used the weaker copy, so quota pacing, the
quiet-hours opt-out, escalation and auto-muting only existed on the half that is
being deleted; `reminders.agreement.test.ts` is what holds them together. And a
quota's cadence — every third day while there is slack, daily when there is not —
needs to know when the last nudge went out, which the phone works back out of the
log rather than storing, so it cannot drift from the log or be left out of a
backup.

**A sticker is written from the app, and checked by reading it back.** `ndef.ts`
is the format — the URI record and the Android Application Record, URI first,
byte-tested against the sequence §3 of research.md measured — and `nfc.ts` is the
only file that knows a radio exists. A write and its read-back are one hold, and
what comes off the chip is judged against what *this build* answers to: its own
manifest origins and its own `applicationId`, both read at runtime. The verdict
names which half is wrong, because "the records are in the wrong order" looks
perfect in every reader app and is the one that fails in the field. Reading is
built first and is what makes the rest checkable; rebinding never touches the
chip, because the tag is dumb (decision 1).

That turned `tag_bindings` from a mirror into a table the phone writes.
`saveBindings` used to delete every row and write the server's list back over it,
which would have deleted each new sticker on the first successful sync — so it is
now a merge that never touches a row flagged `pending_push`, with a sweep in
`sync.ts` beside the habit sweep and a `holdTags` in the queue, since the server
answers `unbound` for a tag it has not been told about and `unbound` is
permanent. `events.tag_id` is kept locally and carried in the export: "has this
chip ever recorded anything" is the only honest test that a sticker was written
correctly, and a restore that lost it would report every working sticker as never
tapped.

**A streak is no longer a function of which screens were opened.** Window rows are
closed by computing a day, and only today was ever computed, so the streak could
not exceed 1 until somebody opened History. The walk now rebuilds any past date its
rows cannot settle, which generates it from the version in effect, replays the log
and closes what expired.

**History is three views of one month, and none of the new ones writes.** The
screen keeps the calendar it had and gains two grids, daily and weekly, with the
month being looked at surviving a switch between them — one screen rather than a
fourth tab, because they answer one question in three shapes and splitting them
would make somebody navigate to compare. The grids are read by `grid.ts`, which
is two queries against the windows table for the whole screen rather than
`computeHistory`'s loop of `computeDay`: a month of a dozen habits was some four
hundred streak walks to draw thirty-one dots. It also **refuses to materialise**,
and that refusal is the point — `rebuildDay` closes an expired window as `missed`
and persists it, so *asking about* a day the phone never saw would record it as
failed, a habit at a time. The cost is paid in the open rather than hidden: a
cell has six states where paper has two, and `unknown` — nothing recorded, no
grounds to call it a failure — is drawn differently from `off`, a date the habit
was not being asked for. `partial` is drawn as the share of the cell that was
filled, because a cross cannot hold 1.2 of 2 L. A quota's period is one cell,
since `windowDateFor` already files its window under the period's first day, so
the weekly grid is the same component with a different label. Each column says
what share of its *judged* days were complete, and an em dash where there is
nothing to divide. The range's left edge comes from the log — the earliest
`occurred_at` — rather than from the earliest habit `created_at`, which
`importSnapshot` rewrites on every sync and would have moved somebody's history
by months because a sync happened.

The grid is also the reason **the app is no longer locked to portrait**. Every
other screen is a column of cards and gains nothing from a wide phone, but a
grid is two axes and the glass decides which is which: portrait puts the dates
down the side, landscape puts them across the top the way the paper tracker
does. Sideways is a read and not a target — a row is tappable, a single cell at
those widths is about twenty-five points and would fail the same hit-target
guideline the app already audited itself against — so `HistoryScreen`'s subtitle
asks the grid which layout is in force rather than promising a tap that is not
there. And the paper arrangement is offered only when a month of dates actually
fits it, because `dateColumn` has a `minWidth` and would otherwise overflow the
frame and lose the last days off the right edge with no scroll and nothing
saying so. Rotation is free rather than a remount only because `MainActivity`
already declares `orientation|screenSize|screenLayout|smallestScreenSize` in
`configChanges` — without that, turning the phone would restart the app.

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

1. **The tag is dumb.** It carries an opaque id and nothing else. A sticker is
   reassignable without rewriting the chip — rebinding one is a database write,
   never a chip write — and a cloned tag is worthless without a device token.
   Where the meaning *lives* has moved: it was server-side, and since ids are
   minted on the phone it is `tag_bindings` here, replicated outwards. What the
   chip carries has not changed at all, which is the whole point of the rule.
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
| **Server-side push is on the deletion list, not the roadmap** | Expo Push and the scheduler tick are implemented and tested, and retiring-the-server decision 6 deletes both: half-delivering a reminder from a sleeping laptop is worse than not offering it, and the tick *consumes* the nudge whether or not it went out. The phone is the reminder now. Nothing here needs fixing; it needs removing. |
| **Landing has one account per browser** | Pairing swaps a device token for a cookie, which is right for phase 1 and one person. Shared tags (§1.9) need a way to pick which account a tap belongs to. |
| ~~**A URL on the chip costs two taps, permanently**~~ | **Resolved 2026-08-17, and it was never true of the format in use.** A URL-*only* tag does cost two taps, which is what 2026-08-02 measured. A URL with an Android Application Record beside it dispatches straight to `TapActivity` with no chooser: the AAR narrows the candidates to one activity, so `matched Web link - prompting user` never runs. Measured on the same phone, from the log, on a sticker in daily use. [research.md](./research.md) §3 has the record layout and the dispatcher's own output. **The remaining stickers can be written**, in the two-record format the working ones already carry. |
| **A tap can take 15 minutes to reach the server** | Stage one is done — on mount, on foreground, and a periodic background task. Android will not schedule that task more often than every 15 minutes and defers it on a dozing phone. Closing the gap needs a one-off expedited job fired from the tap, which needs a native module with `HeadlessJsTaskService`. §8.1 has what the delay costs: until the tap lands, the server believes it did not happen, and a reminder can scold the user for something already done. |
| **The notification never gains the server's sentence** | It says "Water recorded" at tap time and stays that way; the real number only appears on the app's screen. Rewriting it after a drain means posting from JS, which means `expo-notifications` — and that brings startup `ContentProvider`s onto the path being measured. Worth doing when push reminders arrive, since that dependency is coming anyway. |
| **The tag origin and the cleartext exception are the same value** | `plugins/withTapHarness.js` derives the HTTP-in-the-clear exception from `NFC_TAGS_TAP_ORIGIN`, which is the origin on the *chip*. They coincide today. The day the chip carries a domain and the server is still a laptop on `http`, the exception disappears and a release build silently stops reaching the server — the exact failure the README already documents an afternoon lost to. Taking a list makes that day survivable, since the `http` laptop can stay in it beside the `https` domain, but it does not separate the two values. §4's step 1 does, against the backup destination. **It has already fired once with no domain involved**: a DHCP lease moved the laptop, and correcting the address in Settings would not have been enough on a release build, because the exception names the host that was baked in. The list is what makes that survivable — the old origin stays first so written chips keep dispatching, and the new one is there so the exception covers where the server actually is. |
| ~~**One intent filter, one origin**~~ | **Fixed 2026-08-17.** `NFC_TAGS_TAP_ORIGIN` takes a comma-separated list and `plugins/withTapHarness.js` emits one `<intent-filter>` per origin — one filter each rather than several `<data>` children in one, because Android combines a filter's data attributes combinatorially and would match the first scheme against the second host. Verified by prebuilding with two origins and reading the manifest. The cleartext exception follows only the `http` ones. |
| **The backup does not carry the sticker list** | `exportResponseSchema` is profile, habits and events. `tag_bindings` is not in it, and a restore onto a wiped phone would bring back the log and the goals and leave every chip on a bottle resolving to nothing — a tap queued and attributed to nobody. It is masked today by `GET /v1/tags`, but that is authority plumbing and dies with the server (retiring-the-server §1), so the day the server is only a backup holder is the day this becomes data loss. A fourth property for §2.2's list, beside skips and achievements. |
| **A chip cannot be read back in the hold that wrote it** | Measured 2026-08-17 on a Pixel 9a. `writeNdefMessage` resolves, an immediate `getNdefMessage` in the same session reports the chip as **blank**, and the same chip read two minutes later in a fresh session carries both records in the right order — same chip id. `reconnectAfterWrite` did not change it. So the in-session read-back was not describing the chip, and it was worse than no check: it called a perfect sticker blank and the screen then refused to bind it. Verification is a second hold through the read path, which works. The write rejecting is the signal that a write failed. |
| ~~**The tap stopwatch has not been re-run since the NFC library landed**~~ | **Re-run 2026-08-23, and the library costs nothing measurable.** Cold, release, shared process: `process start → toast` is **91 ms** against a 300 ms budget, with `Application.onCreate` at 30 ms of it — beside the 109 ms recorded before `react-native-nfc-manager` was autolinked. Read from *Settings → Diagnostics* on the same phone, from real taps rather than a synthetic launch. |
| **The chip half of the writer is unverified on hardware** | `ndef.ts` is tested at the byte level and `nfc.ts` builds and bundles, but no chip has been held to a phone. What is untested is everything the emulator cannot have: the reader session taking precedence over tag dispatch (so writing a sticker does not also log a phantom tap), the read-back inside one hold, and how the library words the failures `classify` matches on. |
| ~~**Calendar shape for quotas**~~ | **Decided 2026-08-25, and the answer was a second view rather than a different pip.** The weekly grid draws one cell per period, which is what the windows table already holds — `windowDateFor` files a quota's window under the period's first day, so the period row *is* the aggregate and there was never anything to aggregate. The calendar mode is untouched and still draws cell-per-day, so a quota still looks sparse *there*; that is now a choice about one of three views rather than the only rendering there is. |
| **A quota created mid-period has no window for that period at all** | `rebuildDay`'s creation guard refuses to materialise a window date earlier than the habit's creation date, which is right for a day and wrong for a period: a quota's window is filed under the period's *first* day, so a gym habit created on a Wednesday has no window, no progress and no nudges until the following Monday. Found while merging the reminder rule sets, where it is the reason the phone's quota test has to pre-date its own period. |
| **`max_per_day` starts its allowance again on every replan** | The plan applies the cap to its own front (`planReminders`) because nothing will be awake to count as they fire, and it never registers an instant that has passed. So a habit capped at two nudges gets two more every time the day is replanned after some have fired — an app opened three times in an afternoon can be nudged six times. Counting honestly needs to know how many fired today, which means replaying the day's window states against the log the way `lastQuotaNudge` replays a period. Pre-existing; it became visible when the two rule sets were merged and the cap was written down as one rule counted two ways. |
| **`auto_mute_after_ignored` is computed and never fed** | The merged rule set honours an `ignoredStreak`, and the phone passes none, because it has no record of which nudges produced an event. No habit configures the field today. See what-the-engine-gets-wrong §2.4. |
| **Snooze not built** | `POST /v1/windows/:id/snooze` is designed but needs a `snoozed_until` column and a check in the reminder engine. `skip` covers the escape hatch; snooze is the softer version of it. |
| **The seed still only creates accounts** | `seedProfile` always mints a new user, so it cannot add to an existing one. That no longer matters for habits, which `POST /v1/habits` covers, but importing a whole profile into a live account is still not a thing. |
| **Backfill does not honour `occurred_at`** | `design.md` §4.1 says a past entry is assigned to the window where `opens_at <= occurred_at < due_at`. It is not implemented: `allocate` fills windows in index order and reads `occurred_at` only to stamp `satisfied_at`. Indistinguishable for a normal tap, and wrong for "I did this at 3pm". Fixing it changes cascade semantics, so it needs a decision rather than a patch. |
| **`toInstant` disagrees with its own contract on DST days** | `time.ts` §"Resolves a wall-clock date and time" promises that a nonexistent time shifts *forward* past the spring-forward gap and that an ambiguous time resolves to the *first* occurrence. Measured, it does the opposite of both: `toInstant('2026-03-29','02:30','Europe/Madrid')` returns 01:30 local — an hour earlier, and colliding with the real 01:30 — and the repeated autumn hour resolves to the second occurrence. Harmless in a zone without DST, wrong anywhere else, and identical whether the engine runs on the server or the phone. |
| ~~**Editing a habit deleted the settings the form could not show**~~ | **Fixed 2026-08-23** in `habitForm.ts`. `toDefinition` rebuilt a definition by listing the fields to keep, and `reminders` was not on the list — so raising a goal from the app cancelled that habit's alarms in the same save, with nothing on screen saying so. `color` went the same way, and `dedupe_seconds` and `backfill_hours` carry schema defaults so they were reset rather than dropped. The form now lists what it *edits* and carries everything else, which inverts the failure: a field added to the schema survives because nobody did anything. The round-trip test is built from a definition with every field the schema has, and a second test fails the day that fixture stops covering the schema. |
| **A failing sync costs about half a minute of serial timeouts, every foreground** | Measured 2026-08-23 from *Settings → Diagnostics* on a phone whose server had moved. Each dead request costs ~2.3 s of connect timeout, and `pushTags` issues one `GET /v1/tags/:id/bind` per sticker in sequence — 13.8 s at worst for eight stickers, against ~96 s total across seven attempts. `pushHabits`, the drain and the snapshot each add one more. It runs on mount, on foreground and every 15 minutes, which makes being unable to reach the server expensive rather than merely quiet. Most of it dies with the server (retiring-the-server §4), so this is an argument for the deletion rather than for a concurrency fix. |
| ~~**Health Connect is a spike, not an integration**~~ | **Wired 2026-08-23** (`health.ts`, `healthSync.ts`, `HealthConnectModule.kt`) — a logged entry mirrors into Health Connect immediately, and every sync re-offers the last two days so a refused permission or a dead binder self-heals. `HealthSpikeActivity` is the earlier, now-superseded spike; `where-the-engine-runs.md` §3.3 still has the numbers it settled (84.7 ms cold, 4.8 ms warm, dedupe on `clientRecordId`). **What it wires to stopped working the day after it was wired, silently, and was found by reading Health Connect's own app on the phone** (2026-09-03): two real entries on Aug 23, then nothing — not because the mirror broke, but because `habits` on the API server has no `health_record` column, so `createHabit`/`updateHabit` (`apps/api/src/services/habits.ts`) dropped the field on the way in and `toDefinition` (`apps/api/src/domain/mappers.ts`) had none to hand back out. `importSnapshot` pulls a fresh snapshot on every sync and only skips a habit with `pending_push` still set — and the push that carried `health_record` up had already succeeded and cleared that flag, on a server that never stored what it was sent. So the toggle read back as off within one sync of being turned on, on every phone, silently — `mirror()` has nothing to say when a habit is simply not asking to be mirrored. **Fixed same day**: the column, the migration (`apps/api/drizzle/0006_fresh_sleepwalker.sql`), both mappers, and a round-trip test in `habitLifecycle.test.ts` that creates a habit with `health_record` set and asserts it survives `GET /v1/export` and a PATCH to an unrelated field — the exact path that silently lost it. **Needs a restart of the actual server** the phone points at before the fix takes effect there; the code fix alone does nothing for a server still running the old build. |
| ~~**A person's sync could not outrun the backoff**~~ | **Fixed 2026-08-23.** After an outage long enough to reach the ladder's half-hour ceiling, "Sync now" found nothing due and sent nothing, three times in a row, against a server answering in 40 ms. `resume()` moved only `stalled` entries; `retryNow()` now brings held retries forward and `syncNow` takes `{ asked }` so only a person triggers it — an automatic run keeps honouring the ladder, since each dead request costs 2.3 s. The panel also stopped reading a stored `last_error` as a report on the run that just happened, and says when the queue will try by itself. |
| **The phone cannot skip a day at all** | `skipped` is written by `POST /v1/windows/:id/skip` and by the server's surplus-window trim, and by nothing on the device. So §2.2's "the backup must carry skips" is currently vacuous here: there is nothing to carry. It is a missing feature before it is an export defect, and the escape hatch the streak rules already respect does not exist where the writer is about to be. When it arrives it belongs in the log as `source: 'skip'`, keyed to a habit and a day rather than to a window id — a window id is derived and moves when a goal changes. |
| **Achievements exist only on the server** | No table on the phone, so §2.2's second property is vacuous here too, for the same reason. `achievements` and `summariseWeek` are the two engine pieces whose only caller is the server (§4 step 7): each needs a phone consumer or an explicit decision to shelve it, and the backup cannot carry what nothing produces. |
| **A backup taken on the phone loses the correction envelope** | `exportedEventSchema` carries `corrected_for` and `entered_at` — [editing-a-past-day.md](./editing-a-past-day.md) §1's audit mark, saying an entry was placed on a past day by hand and when the claim was made. The server stores them on the event row; the phone's `events` table has no such columns, and the envelope lives only on the queue entry that carried the edit outward, which is pruned once sent. `buildBackup` emits null so the shape stays honest, which means a restore cannot tell a tap from a correction. Two columns and a write in `logPastDay`. |
| **SQLite, not Postgres** | Deliberate, to start without infrastructure. All SQL is in the service layer and instants are integers, so the move is a schema swap. |

---

## 4. What comes next

The architecture work has an order and it is not negotiable, because each step is
what makes the next one safe. It is [retiring-the-server.md](./retiring-the-server.md)
§6.2, and steps 1 and 2 of it are done.

**Backup is now overdue rather than merely next.** It was deferred on the
reasoning that a backup protects a log that barely exists, because the stickers
were not written and habits were not being recorded — which was right, and the
writer is what dissolves it. The moment stickers go onto bottles and the app
enters daily use, this phone holds the only copy of a log worth having, and there
is no off-device copy today. Nothing else in this list should be started first.

1. **Backup and restore.** §2.2, and the one thing everything after it waits on.
   **Half of it landed 2026-08-23**: `apps/mobile/src/backup.ts` builds a
   versioned blob — the export plus `tag_bindings` — and puts one back, tested by
   restoring into a database that has never seen it and round-tripping. What is
   left is the part that makes it a backup rather than a function: **an upload
   destination, append-only and retained** (decision 3), **a run that does not
   need the app to be opened** (§2.2 property 3), and **a failure that is
   visible** — the silence that cost a week of sync is the same silence a backup
   uploader would have, and there it costs the only copy. The original wording
   follows, and two of its four properties turned out to be missing features
   rather than export defects (§3):
   the deletion is what makes the phone the only copy, so this has to land first.
   Three properties the current export lacks — it must carry skips (preferably by
   making a skip a row in the log, `source: 'skip'`, which also settles
   what-two-engines-cost §3.4), it must carry achievements, whose unique index
   makes each a once-ever fact, and it must upload without the app being opened.
   Test it against a wiped device, not against a function that returns. While
   here: the cleartext exception has to stop being derived from the *tag* origin
   and start being derived from the backup destination (§6.1.3), and the import
   should materialise history rather than leaving the first streak walk to repair
   a year of days on the first open.

2. **Delete.** §4, one commit per group, each leaving `pnpm verify` clean. Lower
   `BUDGET` in `scripts/check-boundaries.mjs` as the count falls; at zero, drop
   `@nfc-tags/core` from `apps/api/package.json` and delete the script, because
   the build enforces the rule by itself from then on.

3. **Reduce `packages/client`** to a backup uploader. Decision 7.

Then the product work, in the order that maximises what can actually be felt:

4. **Take the sticker writer to hardware**, which is the only part of it that
   cannot be checked from here — see §3's last two rows. Hold a blank chip, a
   working chip and a chip written the wrong way round; confirm that writing one
   does not also log a phantom tap; then re-run *Settings → Diagnostics* and
   record the number beside 109 ms.

5. **The interface, continued.**
   [what-the-app-looks-like.md](./what-the-app-looks-like.md) §6 has the order and
   its own marks. Steps 1 to 3 are done. What is left starts with the thing the
   app has never had — a dialog primitive, which §1.12 and §1.14 both wait on —
   and then the token pass, which has grown by one screen. **The tracker grid
   landed 2026-08-25**, out of order and deliberately: it is what §7.4 asked for
   — gradation, and a day with no record drawn as neither a success nor a failure
   — in the shape of a second view rather than a repainted pip, and it is the
   first screen the app has that reads the log without also writing it. The
   engine defects in
   [what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md) — DST, the
   `limit` shortfall, the `MAX_WINDOWS_PER_DAY` overflow — are independent of
   everything above and pickable at any time.

6. **The rest of the app.** Notification action buttons, a widget, and the
   expedited drain that needs `HeadlessJsTaskService`. §8 fixes the seam and §8.1
   the drain triggers.

7. **Deliver the weekly summary.** `summariseWeek` is built and has no consumer
   on the phone at all — it and `achievements` are the two pieces of the engine
   whose only caller is the server (retiring-the-server §4). Each needs a phone
   consumer or an explicit decision to shelve it. A digest nobody receives is not
   a signal.

8. **iOS.** No tag rewriting needed — Shortcuts matches on the chip UID and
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
- **Biome is the linter and the formatter**, and the working tree is LF
  everywhere (`.gitattributes`), because a CRLF checkout makes the formatter
  report every file as needing changes when not one line of style differs.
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

1. Open the printed `/pair?token=…` link on the phone that will be tapping. It
   sets the session cookie and redirects.
2. Write the stickers **from the app** — *Stickers → Write a new one*. It mints
   the id, writes both records in the order Android needs, and reads the chip
   back to check. A third-party writer is no longer part of this, and neither are
   the tag URLs the seed prints: an id minted here is the one on the chip.
3. Tap a sticker. It reaches `TapActivity` directly, with no chooser and no
   browser, and the notification names the habit.

The browser landing at `GET /t/:tag_id` still exists and still works, for a phone
without the app. It is the only onboarding a sticker can offer a stranger.

**Store that pairing link somewhere durable.** The token behind it is stored only
as a hash and printed once. If it is lost, `pnpm pair "Some label"` issues another
for the same account without revoking the old ones — but only on the machine
holding the database.

The phone has to reach `PUBLIC_URL`, so a laptop on the same Wi-Fi means its LAN
address, and anything beyond that means a real host. **Pin it with a router
reservation** — and note that the reason this document gave for years was the
wrong one. It said the host is written into the tag, so a moved address means
rewriting every sticker. It never did: the host in a chip's URI is matched as a
string by the intent filter and never resolved (§3 above), so a sticker is
indifferent to where the server actually is.

What a moved address really costs was observed on 2026-08-17, and it is worse for
being quiet. The phone keeps its own copy of the server address, so when the
laptop's lease moved the app simply stopped syncing — for a week, with nothing on
any screen saying so, because being unable to reach the server is this system's
normal state and looks identical to a laptop being asleep. And correcting the
address in Settings is **not** enough on a release build: the cleartext exception
is generated from `NFC_TAGS_TAP_ORIGIN` at prebuild time and names the old host,
so `fetch` throws and the queue reads it as being offline. That is §3's "the tag
origin and the cleartext exception are the same value" arriving with no domain
involved at all — a DHCP defect rather than a migration one, which is why §3
listing it as a future problem understated it.

The way through is the list: put the new origin in `NFC_TAGS_TAP_ORIGIN` beside
the old one and rebuild. The old one keeps the written chips dispatching and stays
first, so new stickers go on carrying it; the new one is there so the cleartext
exception covers where the server actually is. Nothing is rewritten.

Note that the cookie only gets its `Secure` flag over TLS.

### The app

Needs `ANDROID_HOME` exported — it is not in the environment — and
`NFC_TAGS_TAP_ORIGIN` set to the origin the stickers carry — scheme included,
since an intent filter matches it exactly and a laptop on a LAN serves `http`
where the design says `https`. A mismatch sends the tap to the browser instead.

**It takes a comma-separated list**, and every origin in it gets its own intent
filter. The first is what the app writes onto a new sticker; the rest are there
so chips written earlier go on dispatching. That is what makes adopting a domain
additive rather than a flag day.

On Windows it also needs `NFC_TAGS_CXX_DIR` pointed at a very short path, because
CMake cannot place its object files under pnpm's virtual store — the README does
the arithmetic.

```bash
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
export NFC_TAGS_TAP_ORIGIN=<the PUBLIC_URL origin>[,<an older origin>...]
export NFC_TAGS_CXX_DIR=C:/cxx
pnpm --filter @nfc-tags/mobile prebuild
cd apps/mobile/android && ./gradlew assembleDebug   # and assembleRelease
```

`prebuild` fails with `EBUSY` on Windows if a Gradle daemon still holds the
previous build's outputs. `./gradlew --stop` first, or skip the prebuild when no
native configuration has changed.

The full protocol, including how to read the numbers and what the emulator can
and cannot prove, is in [apps/mobile/README.md](../apps/mobile/README.md).

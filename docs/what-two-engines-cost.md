# What two engines cost

**Date:** 2026-08-16
**Status:** findings. Most are resolved by deletion rather than by repair.
**Method:** `apps/api/src/**`, `apps/mobile/src/**` (non-UI), `packages/client/src/**`
and the Kotlin tap path read directly; the persistence claims checked against the
**live database** rather than against the schema; migration snapshot `0005`
diffed column-by-column against `db/schema.ts` (they match exactly).

This is the evidence behind [retiring-the-server.md](./retiring-the-server.md).
Companions: [what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md) and
[what-the-app-looks-like.md](./what-the-app-looks-like.md).

Every finding carries a **disposition**:

- **DIES** — resolved by deleting the server or the replication channel. Do not
  spend effort fixing it.
- **SURVIVES** — lives in code the plan keeps. Still owed.
- **PROMOTED** — becomes *more* serious after the deletion.
- **FIXED** — already done, with the commit.

---

## 1. The duplication map

`C` = `packages/core`, `A` = `apps/api`, `M` = `apps/mobile`. "Authoritative" is
what a person actually sees, given `dashboard.ts:69-83` prefers the local engine.

| Computation | C | A | M | Drifted | Keep |
|---|---|---|---|---|---|
| Materialise a day's windows | `generateWindows` | `ensureWindows` — insert-once, mutated in place | `rebuildDay` — regenerate and replay on every read | structural | **M** |
| Frozen plan for a past day | — | none; PATCH regenerates | `storedWindows` + versions | yes — A can rewrite history | **M** |
| Allocate an event | `applyEvent` | calls C | calls C | no | shared, correct |
| The day's logged total | — | `services/logged.ts:46-115` | `engine.ts:539-577` | equal algorithm, different filters | **M** |
| Streaks | partial | `services/streak.ts` (incl. `best`) | `engine.ts:480-537` (current only) | **yes, materially** — §3.1 | neither; belongs in **C** |
| Progress / `behind_by` | `progress.ts` | calls C | calls C | no | shared, correct |
| The displayed sentence | `message.ts` | passes `overLimit` | **never passes it** | yes — §3.2 | **M**, missing a branch |
| Quantity formatting | `formatQuantity` | via C | **two private copies** | yes — §3.3 | **C** |
| Habit state → colour | — | — | four sites in M | n/a | presentation; collapse |
| Month / history | — | `services/calendar.ts` (conflates "no record" with "does not apply") | `computeHistory` + `month.ts` | yes, A known-wrong | **M** |
| Reminder decisions | **two forked rule sets** | uses `evaluateReminders` | uses `planReminders` | **yes, inside C** | merge — see engine doc §2.4 |
| Habit versioning | — | `habitVersions.ts` (223 ln) | `versions.ts` (340 ln) | near-identical; opposite fallback | **M** |
| Skipped windows | type only | **only writer** | **read ×3, never written** | yes — §3.4 | neither today |
| Debounce | `isBouncedRead` | does not exclude voided | excludes voided | yes — §2.6 | **M** |
| Achievements / weekly summary | 291 lines | only consumer | **absent** | n/a | orphaned by the deletion |

---

## 2. Data loss in the replication channel — all DIES

Six paths by which a tap disappears permanently. Every one is a property of
having an authority to replicate to.

**2.1 A 4xx on a batch drain destroys the whole batch — up to 200 taps.**
`packages/client/src/queue.ts:352-357` applies one verdict to every entry;
`outcome.ts:44-48` makes every 4xx except 408/429 `rejected`;
`queueStorage.ts:140` never selects a `rejected` row again and `queue.ts:470-483`
revives only `stalled`. A stale device token (401 from `auth.ts:26`) loses forty
queued taps, which remain counted in the local log — permanent divergence. Only
the single-event path is tested (`queue.test.ts:223-268`).

**2.2 Logging against a phone-created habit, while online, loses the entry.**
Decision 7's `hold` set guards `drain` but not `tap`. `dashboard.ts:226` sends
immediately, the server 422s `habit_not_found`, and `dashboard.ts:235` then skips
`recordLocalEvent`. The entry exists nowhere. Same shape for `logCorrection` on a
timezone mismatch (`logEvent.ts:215`).

**2.3 A device clock more than two minutes fast loses every NFC tap.**
`TapActivity.kt:57` stamps wall-clock; `applyEvent.ts:92-94` rejects
`future_timestamp`, and `correction: true` waives only `backfill_too_old`. A
secondary effect: `ingest.ts:107` sets `next_attempt_at = occurred_at`, so a
clock days ahead makes the entries invisible to every drain for that long, while
`pendingCount` keeps reporting them. *Measured on the device 2026-08-16: the
phone's clock is one second behind the host, so this was never live.*

**2.4 Archiving a habit destroys the taps still queued for it.** `sync.ts:260`
pushes habit writes before `sync.ts:178` drains; `applyEvent.ts:83-85` then 422s
each entry as `inactive_habit`.

**2.5 A tap on an unbound sticker is discarded** (`queue.ts:392-401`) while
`SyncPanel.tsx:204-209` promises it is held until the server answers.

**2.6 The two engines debounce against different candidate sets.**
`isBouncedRead` is documented as the one function both sides must agree through
(`applyEvent.ts:55-66`), and they feed it different inputs: `snapshot.ts:444-448`
excludes voided entries, `logEvent.ts:266-281` does not (and `voidEvent.ts:83`
leaves `status = 'applied'`). Undo a tap, tap again inside the window: the phone
counts it, the server calls it a duplicate, and the queue treats `duplicate` as
success. The phone's rule is the correct one.

**Related, and SURVIVES:** the bounce window has five defaults —
`schemas/habit.ts:142` says 10, `db/schema.ts:74`, `applyEvent.ts:26`,
`logEvent.ts:263` and `sync.ts:317` all say 60. The live database has
`hydration` at 60 and the rest at 10. Deleting the server removes three of the
five; the zod/core disagreement remains. See the engine doc §3 for the related
scope bug (`shortcut` and `api` are debounced despite the documented contract).

---

## 3. Defects the server was masking — all SURVIVE

These are the important ones. Deleting `apps/api` does not fix them; it makes
each the only behaviour there is. All are recorded in
[retiring-the-server.md](./retiring-the-server.md) §4.

**3.1 The phone's streak is a function of which screens were opened. — FIXED
2026-08-17.**
`engine.ts:488-492` reads persisted window rows; rows are only closed for the day
`rebuildDay` ran on (`engine.ts:421-424`); `computeToday` rebuilds today only
(`engine.ts:87-92`). Yesterday keeps whatever status it held when the app was
last open — `pending` for any habit whose last window closes after that — so
`complete.get(yesterday)` is false and the walk breaks at `engine.ts:531`. **The
phone's streak cannot exceed 1** unless the person opens History, which rebuilds
a range and repairs the rows as a side effect. A fresh install is worse:
`importSnapshot` writes no window rows at all, so the whole past reads as
incomplete. The server had no such hole — `scheduler.ts:81-115` swept every
pending row on each tick, and **that sweep now has no owner**.

**The fix is not that sweep.** Porting it would close rows that exist, and half
of this defect is days that were never materialised at all — a fresh install, or
any day the app did not run. So the streak walk repairs what it reads instead:
where the stored rows cannot settle a date, it rebuilds that day, which generates
it from the version in effect, replays the log into it and closes what expired.
Demand-driven, bounded by the run itself, and settled afterwards, so the second
walk reads the rows straight off. `streak.test.ts` states it as the property the
defect violated — asking about today alone must answer what materialising every
day answers — over runs of one, two, five and nine days.

One consequence to carry into the backup work: the first computation after a
restore repairs every day of the run, which for a long streak is a slow first
open. Materialising history as part of the import is the natural home for it.

**3.2 The phone can never say "over your limit".** `domain/state.ts:71` threads
`overLimit` into `buildProgressMessage`; `engine.ts:164` calls it with no options,
and `over_limit` appears nowhere in `apps/mobile`. `engine.ts:418` discards the
flag `applyEvent` returns. A `limit` habit past its ceiling reads "6 of 5 · on
track".

**3.3 `formatQuantity` exists three times and the two on screen are wrong.**
`TodayScreen.tsx:328` and `HabitScreen.tsx:209` are hand copies doing only the
ml→L promotion, with no pluralisation. The engine's sentence reads "2 of 3 doses"
while the button beside it reads "+ 1 dose". The core version is exported
(`core/index.ts:39`) and imported by nobody.

**3.4 `skipped` cannot survive on the phone.** Written only by
`routes/windows.ts:43` and `services/habits.ts:327` — both on the deletion list.
Read at `day.ts:32`, `engine.ts:499`, `engine.ts:681`. But `engine.ts:381`
hardcodes `pending` for every generated window and `engine.ts:614-626`
deliberately does not read status back, so a skip cannot survive one rebuild —
and window status is not in the export schema (`schemas/api.ts:596-613`), so it
cannot even reach the phone. **Live evidence:** the database holds one, on
`hydration` 2026-08-10.

**3.5 The reminder planner is the weaker of two forked rule sets.** Detailed in
[what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md) §2.4 and §2.5.
Merging is a prerequisite for the deletion.

**3.6 `as never` launders unvalidated strings into `EventSource`** at
`engine.ts:408` and `snapshot.ts:490`. The local `events` table stores `source`
as free TEXT, so an unrecognised value silently falls out of
`DELIBERATE_SOURCES` and gets debounced. Otherwise the tree is clean: zero
`as any`, zero `@ts-ignore`.

**3.7 The backoff ladder never engages.** `sync.ts:175` calls `queue.resume()` on
every run, resetting `attempts = 0`, so nothing ever becomes `stalled`, the
exponential ladder never applies, and jitter is never configured. The "phone in a
tunnel for six hours" case the module was written for is not handled. `packages/client`
shrinks under decision 7 but the retry policy has to survive in some form.

**3.8 Two concurrent `syncNow` runs on every foreground.** `App.tsx:70-82` and
`SyncPanel.tsx:82-87` register separate listeners, and the re-entrancy guard is
per-`EventQueue` instance while `sync.ts:388` builds a fresh one each call. Real
effect: `ingestSpool` runs twice, and the second `remove` of an already-deleted
file throws and **aborts ingestion of the remaining spool files**.

**3.9 Undo racing an in-flight drain leaves a phantom entry.** `queue.ts:223-226`
writes `cancelled` while a drain that already sent the entry then overwrites it
with `sent` (`queue.ts:387-390`). The person was told "cancelled" and the server
holds an entry nobody will reverse. Widened by 3.8.

**3.10 Non-atomic writes on two paths documented as atomic.** `spool.ts:76-85`
deletes the target before moving the temp file into place, so a kill in between
loses `labels.json` and every tap shows "Tap recorded" instead of the habit's
name. `bindings.ts:56-70` does `DELETE` then per-row inserts outside a
transaction, so a kill in between makes every tap unattributable.

**3.11 Orphaned `.tmp` spool files accumulate forever.** `TapSpool.kt:43,54-66`
writes `<uuid>.tmp` then renames; `spool.ts:30` filters on `.json`, so nothing
ever lists or deletes a `.tmp` left by a process death mid-tap.

**3.12 A rebound tag files a queued tap under the wrong habit on one side.** The
phone resolves the binding at ingest (`sync.ts:303-304`), the server at drain
(`logEvent.ts:228-247`), and `importSnapshot` never rewrites `habit_key`
(`snapshot.ts:172-176`), so the divergence never heals. *Mostly DIES with the
server, but the local attribution timing is the phone's own and stays.*

**3.13 `toRequest` can throw and block the whole queue.** `queue.ts:544` calls
`new Date(occurred_at).toISOString()`; `ingest.ts:84` only checks
`Number.isFinite`, so an absurd instant throws a `RangeError` inside the drain's
try and is misclassified as `offline` — every entry in the batch fails forever
while the UI reports a network problem.

---

## 4. Reminders — FIXED, and what it revealed

**4.1 Local reminders were dead code.** `reminders.ts:60` `planToday` and `:114`
`refreshReminders` had **no caller outside their own test file**;
`reminders.json` was never written (no `ReminderSink` implementation existed) and
no native code read it. A pipe built and connected at neither end.

**4.2 Server reminders could never be delivered, and were consumed anyway.**
No `expo-notifications` dependency and no `googleServicesFile`, so no FCM
registration; `ApiClient.setPushToken` (`api.ts:166`) was never called, so
`pushToken` was always NULL and `expo.ts:69-72` returned `{delivered:false}`; and
the transport targeted channel `habit-reminders` while the app created only
`tap.v2`. Meanwhile `scheduler.ts:196-223` inserted the row and advanced
`windows.remindersSent` **even when delivery failed**, so the nudge was spent
without being sent — and that cursor never rewinds.

**FIXED** in `9718d5a`, `2e829a2` and `3a68a58`: the plan is registered through a
`ReminderScheduler` port with one `expo-notifications` implementation, reconciled
on identity, cancelling before scheduling, and replanned on every local write
that touches today.

**Verified on hardware, Pixel 9a, 2026-08-16.** Before: zero alarms in
`dumpsys alarm`. After launching the release APK: one alarm per reminder the
day's plan still owed, each at the instant the habit's config asks for, tagged
`expo.modules.notifications.NOTIFICATION_EVENT`, with the `habit-reminders`
channel created and `exactAllowReason=permission`.

The before/after count is the check worth repeating, and it needs no knowledge
of what the account contains: an alarm is held by the system and fires hours
later with nothing running to watch it, so `dumpsys alarm | grep <package>`
going from zero to non-zero is the only evidence available before an evening
passes.

---

## 5. Server-side defects — all DIES, recorded so nobody fixes them

- **`rebuildWindows` runs on every PATCH** (`habits.ts:237`), including a rename,
  and **resurrects a deliberately skipped window** (`habits.ts:288-303` resets to
  `pending` with no status guard). Its twin has the guard —
  `voidEvent.ts:123-124` — which is the evidence it is an oversight.
- **The same rebuild fabricates a `periodic` window on a day it is not due**: it
  never passes `lastCompletedDate` where `ensureWindows` does
  (`habits.ts:281-286` vs `windows.ts:71-77`), and a missing anchor means "due
  today" (`generate.ts:266-267`). Renaming a habit can break a streak.
- **Voiding an event spans three unwrapped transactions**
  (`voidEvent.ts:82-84`, `:120-131`, `:170-181`). A crash between the second and
  third leaves **every window for that day zeroed and `pending`** with the events
  intact, and nothing outside these paths ever recomputes.
- **`updateHabit` writes the row and its version non-atomically**
  (`habits.ts:207` then `:227-235`), so a crash between them leaves the edit with
  no effect while `GET /v1/habits` reports the new value. `createHabit` has the
  same shape, and its repair mislabels an asserted plan as `backfilled`.
- **Performance**: missing index on `events (user_id, occurred_at)`
  (`listEvents.ts:39-53`) and on `events.tag_id`; `reminders_user_date_idx` serves
  no query while the query that exists has no covering index;
  `achievements.ts:38-42` runs an unbounded `count(*)` on **every applied tap**;
  `today.ts` issues ~11 queries per habit; `auth.ts:46` turns every read into a
  write on the ambient clock, taking the WAL write lock.
- **The scheduler has no re-entrancy guard** and `reminders_sent` is a
  read-modify-write across an `await` on the network (`scheduler.ts:195`,
  `:217-220`), so a slow Expo call sends the same nudge twice.
- **No device revocation, no logout, no rate limiting.** A leaked token is valid
  forever; the session cookie is the same token with a one-year `maxAge`.
- **Any user can rename any tag they can name** (`tags.ts:164-166` is not scoped
  to the caller, and the id is printed on the sticker).
- **Archiving leaves today's windows to rot** into `missed` (`habits.ts:143`),
  where pausing marks them `skipped`. **`restoreHabit` force-unpauses** and works
  on habits that were never archived (`habits.ts:163`).
- **A tap acknowledges reminders from any date, unboundedly**
  (`logEvent.ts:165-168`), defeating the auto-mute the ignored streak drives.
- **`foreign_keys = ON` is a landmine for the first table-rebuild migration** —
  the pragma is a no-op inside a transaction, which is where Drizzle's migrator
  wraps everything, so the `DROP TABLE` would run with FKs enforced against nine
  tables. Harmless for `0001`–`0005`, which are all `CREATE`/`ADD COLUMN`.
- **The landing page can double-log and says the opposite.** `page.ts:167`
  comments that a retry reuses the idempotency key; the code mints a fresh one
  per `log()` call, so a lost *response* becomes a second entry — under the
  message *"No connection. Nothing was recorded."*

---

## 6. PROMOTED — the export

**`GET /v1/export` silently loses every skip.** `exportSnapshot.ts:13-17` argues
windows are excluded because they are derived. True for `satisfied`, `missed` and
`filled_value`; **false for `skipped`**, which is user input living only in
`windows.status`. Achievements are absent too, and their unique index makes each
a once-ever fact.

Today this is an inconvenience. Under
[retiring-the-server.md](./retiring-the-server.md) the export becomes the backup
format and the only off-device copy, so restoring one would turn every day
someone deliberately sat out into a day they failed — destroying exactly the
streaks the escape hatch exists to protect.

Preferably a skip becomes a row in the log (`source: 'skip'`), which makes the
"windows are derived" claim true instead of aspirational, and resolves §3.4 at
the same time.

---

## 7. Things checked that are correct

Recorded because a list of only defects misrepresents the tree.

- **All instants are `INTEGER` epoch-millis** — verified across all 15 timestamp
  columns. The `text` ones are local dates and wall-clock times, not instants.
- **`client_event_id` is genuinely unique-constrained**, scoped per user
  (`schema.ts:228`), and the live database has zero duplicates and zero orphans.
- **Void is idempotent by construction** — it recomputes from surviving events
  rather than subtracting (`voidEvent.ts:16-23`).
- **`ensureWindows` is race-safe** — `onConflictDoNothing` then re-read.
- **No XSS in the landing**; **tag ids are 60 bits with no modulo bias**
  (`ids.ts:16-23`); **no route is missing auth**.
- **`0004_corrections.sql` is safe** despite its hand-written name — two
  `ADD COLUMN`s, and the snapshot agrees.
- **Migration `0005` matches `db/schema.ts` exactly**, and tests run the real
  migrations against `:memory:`.
- **The tap's "append, then delete" ordering holds in code**, with the Kotlin
  side's fsync-then-rename, and the missing directory fsync disclosed in its own
  comment.
- **`packages/core` is genuinely pure**, and dependency direction is correct
  throughout: `schemas` takes `core` as a devDependency and imports it type-only;
  no app imports another app; no deep imports past any entrypoint.

---

## 8. The blind spot that let all of this accumulate

At the time of the audit the suite was 753 tests, all passing.

`apps/mobile/src/engine.test.ts` is the only thing holding the two engines to
each other, and it compares against a **captured fixture**
(`src/__fixtures__/serverDay.ts`), so it can only catch drift that predates the
capture. The fixture is one day, two habit types (`count` and `deadline`), one
timezone, `source: "api"` only, no versions, and **`streak_days: 0` on both
habits** — so the cross-engine streak assertion is vacuous. Everything after
line 137 asserts the phone against the phone's own design notes: valuable
regression tests, tautological as drift detectors.

The highest-value tests that do not exist, in order:

1. **A streak is a function of the log, not of which days were visited.** Build a
   log, compute only today, assert the streak equals a full `computeHistory`
   pass. Catches §3.1, and it is a property rather than a fixture.
2. **Rebuild is idempotent and order-independent** — replay a day's events
   shuffled and assert an identical `TodayResponse`.
3. **`sum(allocations) + bonus === event.value`** for every schedule kind.
4. **Ingest debounce ≡ replay debounce** — feed one event stream through
   `localRecorder` and through `rebuildDay` and assert the same total. This is
   the shape of §2.6.
5. **`planReminders` and `evaluateReminders` agree** on which windows deserve a
   nudge. Catches the engine doc's §2.4 and §2.5 at the point of introduction.
6. **Every `WindowStatus` round-trips a rebuild.** Catches §3.4.
7. **A `limit` habit over its ceiling produces the same sentence on both paths.**
   Catches §3.2.

Also worth recording: `packages/schemas/src/compat.ts` asserts less than it
claims. `todayWindowSchema.status` re-declares the enum inline
(`api.ts:202`) instead of using `windowStatusSchema`, so the one assertion about
window status does not cover the shape that crosses the wire; `HabitPlan` — the
thing versioning is built on — is asserted against nothing; and
`_HabitDefinitionIsUsable` uses `Extends`, which is one-directional, so a core
field the schema stops emitting still compiles.

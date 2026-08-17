# Retiring the server

**Date:** 2026-08-16
**Status:** accepted, not yet built
**Background:** [where-the-engine-runs.md](./where-the-engine-runs.md) decided the
phone is the engine and was accepted on 2026-08-03.
[moving-the-engine.md](./moving-the-engine.md) is how that gets done, in phases.
This file finishes it: it removes the half that was kept, and says what replaces
it.

This supersedes the hybrid premise running through `moving-the-engine.md`, and
amends `status.md` §1 and §3.

---

## 0. Why the hybrid existed, and why that reason has expired

The server was not left standing by accident. Two arguments kept it, and both
were good at the time:

1. **The engine ran there first.** The inversion was a migration, and a migration
   keeps both sides alive while it is in flight.
2. **Someone else might want to point their own client at a server.** Keeping the
   API meant keeping that option open.

The first has simply run out of road — the migration is a year of work old and
the second side was never retired, which is the whole of §0.2 below.

The second is worth answering properly rather than dismissing, because it is the
better argument. **The option is preserved by `packages/core`, not by
`apps/api`.** The core is pure: no I/O, no ambient clock, no dependencies, `now`
always a parameter. Anyone who wants a server-side engine writes one against it,
the same way `apps/mobile` did. What `apps/api` holds today is not that option —
it is a *second implementation*, mid-migration, of computations the phone already
performs, and the two have measurably drifted. Deleting a drifted copy does not
close a door; it removes a thing that has to be kept in step with the copy that
is actually used.

Git keeps it, besides. If a server-side engine is ever wanted, it comes back as a
branch, not as a maintenance burden carried in the meantime.

### 0.1 What the hybrid has cost, counted

A review on 2026-08-16 of the whole tree, against a live database rather than
against the docs, found 16 defects rated grave outside the user interface.
**Twelve of them are properties of having two engines, and are deleted rather
than fixed by this work.** They are listed in §5 with their causes, because a
decision this large should be answerable to the evidence for it.

The evidence is not theoretical. The live database contains a day —
`hydration`, 2026-08-10 — where the server holds five windows of 500 ml under a
habit whose target is 2000. It is internally inconsistent *on the server alone*,
and the phone answers a different number for the same day. Neither side is
wrong by its own rules, and nothing in the system can notice.

### 0.2 The shape of every one of these bugs

They are not a scatter. Every one is an instance of the same three sentences:

- **A fact is computed in two places, and one place changed.** The bounce window
  has five homes and one of them was shortened. A skipped window is written by
  one engine and unrepresentable in the other.
- **A disagreement between the two becomes permanent loss.** The queue marks a
  rejected entry terminal, and `resume()` revives only stalled ones. Any
  momentary difference of opinion — an unknown habit, an archived habit, a
  clock two minutes fast, an unbound tag, a stale auth token — converts into a
  tap that exists on the phone and will never exist on the server.
- **The half that is not authoritative still acts.** The scheduler burns a
  reminder that was never delivered. A rename rebuilds windows and breaks a
  streak.

One engine cannot disagree with itself. That is the entire argument.

---

## 1. The rule, which is the whole of the design

> **The server must not import `packages/core`.**

A server that understands what it stores will eventually compute something, and
the moment it computes something there are two opinions again. The rule is not a
style preference; it is the invariant that makes everything below hold, and it is
mechanically checkable — one grep, in CI, alongside the build.

What the server becomes:

| | |
|---|---|
| **Knows** | accounts, devices, opaque blobs, when each arrived |
| **Does not know** | habits, windows, events, streaks, progress, time zones, schedules |
| **Endpoints** | `PUT /v1/snapshots`, `GET /v1/snapshots`, `GET /v1/snapshots/:id`, plus auth |
| **Size** | roughly 200 lines, against 5,122 today |

It never parses a snapshot, never validates its contents against a domain
schema, and has no opinion about whether the day inside it makes sense. It is a
dated blob store with a password.

### Why not the alternatives

| Option | Verdict |
|---|---|
| Keep the hybrid | Is the status quo, and §0.1 is the bill for it. Nothing in the plan retires the second engine, so the drift is unbounded. |
| Server keeps the log, phone keeps a cache | The current design, restated. The phone already writes locally before it sends, so the log is already on the phone; this only reintroduces the question of which copy is right. |
| Server validates snapshots against `packages/schemas` | Tempting, and it is the thin end. Validation is an opinion about the domain, and an opinion requires a version, and a version requires the server to be upgraded in step with the phone — which is the coupling this work exists to remove. Let a malformed snapshot be the phone's problem. |
| No server at all | Loses the only off-device copy. §2.2 explains why that is a launch blocker rather than a simplification. |
| Real multi-device sync | The correct answer for two writers, and a genuinely hard problem — mergeable logs or CRDTs. There is one phone. Do not pay for it now; §7 names what would trigger it. |

---

## 2. What the phone has to gain first

Two things the server is doing today have to exist locally *before* it can go.
Neither is speculative — one is already written and unwired.

### 2.1 Reminders become local, and are better for it

The server is the worst available host for this. It is a laptop on DHCP that
sleeps, and the engine already gives up on a reminder whose moment passed while
it was closed (`MAX_LATENESS_MS`, `packages/core/src/reminders.ts`) with no
catch-up. The device that is always awake and always present is the phone.

The work is smaller than it looks, because most of it is done:

- `packages/core/src/reminders.ts` is pure and already runs on the phone.
- `apps/mobile/src/reminders.ts` has `planToday` and `refreshReminders`, written
  and tested. **Neither has a caller outside its own test file**, and
  `reminders.json` is never written — no `ReminderSink` implementation exists,
  and no native code reads it. The pipe is built and connected at neither end.

What is missing: a sink that writes the plan, an alarm that fires from it, and
`expo-notifications`, which the app does not currently depend on.

Two decisions that were previously implicit and should be stated:

- **`ReminderEntry` gains a stable id.** It has none today, so there is nothing
  collision-free to key a `PendingIntent` or `notify(id)` on — `habit_key` plus
  `at` is the only candidate and `at` moves on every replan.
- **Inexact alarms are the default.** Android 12 requires a permission for exact
  alarms and Android 14 denies it by default outside clock and calendar apps.
  `setAndAllowWhileIdle` fires within the maintenance window, which is a few
  minutes of slop and irrelevant for a habit. Exact remains available because
  this app is installed by hand and no store policy applies to it — but the
  design should not need it.

The `expo-notifications` dependency was previously avoided because its startup
`ContentProvider`s sit on the tap path being measured. The measurement has room:
109 ms of a 300 ms budget. `status.md` §3 already concluded that dependency was
coming regardless.

### 2.2 Backup stops being a phase and becomes a requirement

The moment the phone is the only copy, losing the phone loses everything.
`moving-the-engine.md` §3.5 says this and it has been true and unbuilt for
months. Under this design it is the server's only remaining job, so it is not
possible to defer it any further.

Three properties it must have, each of which is a defect in the current export:

1. **It must carry skips.** `services/exportSnapshot.ts` excludes windows on the
   grounds that they are derived. That is true of `satisfied`, `missed` and
   `filled_value`, and **false of `skipped`**, which is user input living
   nowhere else. A restore from today's export turns every day someone
   deliberately sat out into a day they failed — destroying precisely the
   streaks the escape hatch exists to protect. Preferably a skip becomes a row
   in the log (`source: 'skip'`), which makes the "windows are derived" claim
   true instead of aspirational.
2. **It must carry achievements.** Absent today, and their unique index makes
   each a once-ever fact, so they are unrecoverable rather than merely missing.
3. **It must upload without the app being opened.** A backup that only runs in
   the foreground is worth whatever has happened since the last time somebody
   looked at their phone. The existing 15-minute background task is the vehicle.

---

## 3. Decisions taken 2026-08-16

1. **The server keeps no domain state.** §1. Enforced by a CI check that
   `apps/api` does not import `@nfc-tags/core`.
2. **The snapshot is opaque to the server and versioned by the phone.** The
   phone stamps a schema version inside the blob. A server that cannot read a
   snapshot is a server that can never be the reason a restore fails.
3. **Snapshots are append-only and retained.** Overwriting one copy is not a
   backup; a corrupted phone that syncs once destroys the only good copy. Keep a
   bounded history — daily for a month, then thinner.
4. **The web landing is deleted, not preserved as a fallback.** It exists
   because there was no app. There is an app. Keeping it means keeping session
   cookies, the pairing flow, a second ingest path, and a fourth renderer of the
   same day — for a case that no longer occurs. Its own defect list is in §5.
5. **`/pair` and the device-token flow go with it.** Setup becomes: install the
   app, point it at a backup destination. The account exists because the backup
   store needs one, not because a tap needs one.
6. **Reminders are local, and the server-side scheduler, Expo transport and
   `reminders` table are deleted.** §2.1. Half-delivering a reminder from a
   sleeping laptop is worse than not offering it, and it currently *consumes*
   the reminder — `deliver` advances the window's cursor even when delivery
   failed, so the nudge is spent without ever being sent.
7. **`packages/client` shrinks to a backup client.** `EventQueue`, the backoff
   ladder, the rejected/stalled state machine and the batch drain all exist to
   replicate events to an authority. There is no authority. What remains is
   "upload a blob, with retry".
8. **The phone's habit versioning stays and is not affected.** `habit_versions`,
   `planAt`, `toCoreHabit(stored, versionOn(date))` and decision 4 of
   [goals-that-evolve.md](./goals-that-evolve.md) are phone-side, correct, and
   the reason a calendar grid is drawable. Only the server's mirror of them goes.
9. **Nothing is built on the server side of `goals-that-evolve.md` from now
   on.** `apps/api/src/services/habitVersions.ts` and its tests are the second
   copy of something that already works on the phone, and they are on the
   deletion list. Finishing them would be finishing something in order to
   remove it.
10. **`skipped` needs no cross-engine decision any more.** It was the hardest
    open question in the review — the server keeps the row, the phone deletes
    it, both for stated and incompatible reasons. With one engine there is one
    answer, and it is the phone's, with §2.2's requirement that a skip survive a
    backup.

---

## 4. The inventory

### Deleted

| Path | Lines | Why |
|---|---|---|
| `apps/api/src/services/` (most) | ~2,400 | The second engine. `habits`, `windows`, `logEvent`, `voidEvent`, `logged`, `streak`, `calendar`, `summary`, `today`, `achievements`, `habitVersions`, `listEvents`, `scheduler`, `seedProfile` |
| `apps/api/src/routes/` (most) | ~600 | Everything except auth and snapshots |
| `apps/api/src/landing/`, `routes/landing.ts` | ~390 | Decision 4 |
| `apps/api/src/notifications/` | ~250 | Decision 6 |
| `apps/api/src/domain/` | ~180 | Row-to-engine mappers, with no engine to map to |
| `apps/api/test/` (most) | ~19 files | Tests of the above |
| `packages/client` event queue | ~700 | Decision 7 |
| `profiles/`, `scripts/seed.ts`, `scripts/pair.ts` | ~330 | Seeding an account server-side stops being how a habit comes into existence |

Roughly 5,000 lines and the majority of 225 API tests. Note what that number is:
it is the *duplicate*, and the tests that were holding a duplicate to its own
behaviour rather than to the phone's.

### Kept

`packages/core` — the asset, and the thing that keeps §0's second argument
alive. `packages/schemas` — still the contract for the profile format and now
for the snapshot. Every phone-side engine file: `engine.ts`, `day.ts`,
`versions.ts`, `month.ts`, `snapshot.ts`, `dashboard.ts`.

**Kept is not "unchanged", and an earlier draft of this section said so
wrongly.** An audit on 2026-08-16 found three defects the server was *masking*,
in files this work keeps. Deleting the server does not fix them; it makes them
the only behaviour there is.

1. **The phone's streak is a function of which screens were opened.**
   `computeStreak` reads persisted window rows, rows are only closed for a day
   `rebuildDay` ran on, and `computeToday` rebuilds today only. So yesterday
   keeps whatever status it held when the app was last open — `pending` for any
   habit whose last window closes after that. The streak cannot exceed 1 unless
   the person happens to open History, which repairs the rows as a side effect.
   A fresh install is worse: `importSnapshot` writes no window rows at all, so
   the whole past reads as incomplete. The server had no such hole —
   `closeExpiredWindows` swept every pending row on each tick, and that sweep
   now has no owner.
2. **The phone can never say "over your limit".** `over_limit` reaches
   `buildProgressMessage` on the server path and appears nowhere in
   `apps/mobile`. A `limit` habit past its ceiling reads "6 of 5 · on track".
3. **`skipped` cannot survive.** Written only by code on the deletion list, and
   window status is not in the export schema at all, so it cannot even reach
   the phone. Decision 10 says the answer is the phone's; today that means the
   feature is gone rather than moved.

### Orphaned by the deletion, and one of them is a prerequisite

Roughly 490 lines of `packages/core` have exactly one consumer, and it is the
server: `reminders.ts`'s `evaluateReminders` (200), `achievements.ts` (127) and
`summary.ts` (164).

`planReminders` is the phone's replacement for the first, and **it is the weaker
of the two** — verified by running both over the same habit and windows:

- It applies quiet hours unconditionally, ignoring `respect_quiet_hours: false`.
- It has no quota branch at all. A quota window is filed under the period start,
  so on six days in seven it plans nothing, and on the seventh the single offset
  lands on the window's `due_at` — one alarm the moment the week is already
  over. `evaluateReminders` nudges daily with real slack-based pacing.
- It ignores `escalate`, `auto_mute_after_ignored`, and `window.reminders_sent`
  — so a mid-day replan re-registers alarms that already fired.
- It slices `offsets_minutes` without sorting first, where the other sorts, so
  the two pick *different* offsets under a `max_per_window` cap.

That is not a port and its adapter; it is one decision forked in two. **Merging
the rule sets is a prerequisite for step 3, not a follow-up** — otherwise quota
pacing, the quiet-hours opt-out and auto-muting are deleted along with the copy
that implemented them. `achievements` and `summary` need a phone consumer or an
explicit decision to shelve them.

### Deleted on the phone too, and this list is newer than the rest

Added 2026-08-17. The sticker writer landed before this deletion did, and writing
a sticker from the app while the server still resolves taps forced a round of
replication to be built on the phone. It was necessary — the server answers
`unbound` for a tag it has never heard of, the queue treats `unbound` as
permanent, and a sticker minted here and tapped before the laptop next woke would
have counted locally and been refused forever with nothing on screen saying so.
It is also **temporary, and it is recorded here so that nobody maintains or
extends it.**

| Path | Why it goes |
|---|---|
| `pushTags` and `pushHabits` in `apps/mobile/src/sync.ts` | They exist to tell an authority about a row this device already owns. There is no authority afterwards. |
| `hold` / `holdTags` in `packages/client`'s queue and its `drain` options | They hold a tap back until the habit or sticker it names has been accepted by the server. Nothing to accept it, nothing to hold for. |
| The `pending_push` reads and writes in `apps/mobile/src/tags.ts` and the habit equivalent | The flag means "the server has not been told". |

**What stays, and is the part that mattered:** the phone mints its own tag ids and
owns `tag_bindings` outright, and an import merges rather than replacing. That was
a genuine correction — `saveBindings` used to rewrite the whole table from the
server's answer, which is right for a cache and fatal for a writer.

Two notes for whoever does the removal. The `pending_push` columns stay in the
schema forever whatever happens, because migrations are append-only and one that
has shipped is never edited; leaving an unused column is the cheaper of the two
wrongs. And the audit already predicted all of this — `what-two-engines-cost.md`
§2.5 is exactly this defect, marked **DIES**, which is what it still is. Repairing
it early bought a working sticker writer and cost the repair.

### Kept, reduced

`apps/api` — auth, devices, snapshot storage. `packages/client` — an HTTP client
and a retrying uploader.

### Built

A `ReminderSink` and the alarm that reads it (§2.1). A backup uploader and a
restore path (§2.2). A habit-creation path that no longer assumes a seed file.

---

## 5. The defects this deletes

Recorded so the decision is answerable to evidence, and so that none of them is
re-fixed on a branch that is about to be removed. Numbering follows the
2026-08-16 review.

**Deleted with the replication channel:**

1. A 4xx on a batch drain marks every entry in the batch permanently rejected —
   up to 200 taps lost to one stale token.
2. Logging against a habit created on the phone, while online, produces an entry
   that exists nowhere: the server 422s and the local write is skipped.
3. A device clock more than two minutes fast has every NFC tap rejected forever.
4. Archiving a habit destroys the taps still queued for it, because habit writes
   are pushed before events drain.
5. A tap on an unbound sticker is discarded, while the interface promises it is
   held.
6. The two engines debounce against different candidate sets — the server counts
   voided events, the phone excludes them — so an undo followed by a deliberate
   tap diverges by one entry, permanently.

**Deleted with the server engine:**

7. `rebuildWindows` runs on every PATCH and resurrects a deliberately skipped
   window.
8. The same rebuild omits the `periodic` anchor, so renaming a habit can
   fabricate a window that was not due and break a streak.
9. Voiding an event spans three unwrapped transactions; a crash between two of
   them leaves a day permanently zeroed.
10. `updateHabit` writes the habit row and its version non-atomically, so an
    edit can silently have no effect while the API reports the new value.
11. The live divergence of §0.1.

**Deleted with the landing:**

12. Retrying a failed web log generates a fresh idempotency key, so a lost
    *response* becomes a second entry — under a message asserting that nothing
    was recorded.

**Not deleted, and promoted:** the export losing every skip (§2.2). It stops
being an inconvenience and becomes the file everything depends on.

**Not addressed by this work at all:** every user-interface defect in the
review — the ten-second block on the primary action in the app's normal offline
state, the silent write failures, the past-day screen that says "Today", the day
strip that collapses to nothing on a past day, the forms that eat the first tap.
Architecture does not fix those and this document should not be read as
scheduling them.

---

## 6. Order of work

### 6.1 The chip is not a blocker, and the host on it is already dead

A first draft of this document claimed the server could not go until the
stickers were rewritten, on the grounds that a tap is a web request. **That is
wrong, and checking it is what corrected it.**

`TapActivity` receives the dispatched intent, reads `uri.path`, takes whatever
follows `/t/`, writes one spool file and finishes
(`apps/mobile/android-src/TapActivity.kt:39-104`). **It never contacts the
host.** The host exists for exactly one purpose: `withTapHarness.js:263-278`
builds an `NDEF_DISCOVERED` intent filter out of it, and Android matches scheme,
host, port and path prefix as strings. The URL on the chip is a routing token
that happens to look like an address.

So the server left the tap path the day the app could receive a dispatch, and
nobody wrote that down. Three consequences, all of which make this work cheaper:

1. **Deleting the server does not break a single sticker.** The eight already
   written keep working unchanged. No rewrite, no migration, no ordering
   constraint.
2. **The host does not have to resolve to anything, ever.** It is matched, not
   requested. Choosing what the chip carries stops being an expensive decision —
   the only thing still riding on it is the two-tap browser prompt, which needs
   a non-web record type (an AAR or a custom scheme) and is a *user interface*
   improvement, fully decoupled from this document.
3. **The cleartext exception has to be re-derived.** `withCleartextForTapHost`
   grants plaintext HTTP to the *tag* origin, which was the server's origin
   because they happened to coincide. With the server gone, the host that needs
   the exception is the backup destination, and the tag host needs nothing at
   all. This is `status.md` §3's "the tag origin and the cleartext exception are
   the same value", which stops being a latent hazard and becomes a required
   edit in step 3.

One correction to make while nearby: `TapActivity`'s own docblock claims the
dispatch arrives "directly, with no chooser, because only this app declares the
host and the `/t/` prefix". `status.md` §3 records the opposite, measured on
hardware — every browser also declares `NDEF_DISCOVERED` for `http`, so the
chooser always appears. The comment predates the measurement and contradicts it.

### 6.2 The order

1. **Local reminders.** §2.1. First because it is the product's entire promise
   and it currently works by neither path, and because it is the last thing the
   server does that anyone would feel losing.
2. **Backup and restore.** §2.2, including the cleartext re-derivation from
   §6.1.3. Must land before step 3, not after: the deletion is what makes the
   phone the only copy.
3. **Delete.** §4, one commit per group, each leaving the tree green.
4. **Reduce `packages/client`.** Decision 7.

Steps 1 and 2 are the only new construction. Everything else is removal.

---

## 7. What this costs

Stated plainly, because a decision that only lists gains is not a decision.

- **A sticker cannot be tapped from a device without the app.** A guest, a
  tablet, a browser on a laptop. If that ever matters, it returns as an
  installed app, not as a server.
- **A second phone would need real sync.** Two writers is the hard problem —
  mergeable logs or CRDTs — and this design does not have it. The trigger to
  revisit is a *second writing device*, not a second device: a read-only viewer
  can be served from snapshots.
- **The off-device copy is only as fresh as the last upload.** Under the hybrid,
  the server learned about a tap within 15 minutes. Under this design it learns
  when a backup runs. §2.2's third property is the mitigation and it is not
  optional.
- **Restore is a real path that has to be tested with a wiped device**, not a
  function that returns without throwing. Nothing else stands behind it.

---

## 8. What this does not cover

- **iOS.** Shortcuts match on the chip UID and ignore NDEF, so the stickers work
  unchanged; App Intents and a setup guide are still the work. Nothing here
  makes it harder.
- **Multi-device.** §7.
- **The user-interface defects.** §5, last paragraph. They are the larger list
  by count and are untouched by any of this.
- **The `toInstant` DST contradiction** (`status.md` §3) and the backfill
  ordering gap. Both live in `packages/core`, which this work keeps, so both
  survive it unchanged.
- **CI.** There is none today — no linter, no formatter, no automated build.
  Decision 1's import check needs somewhere to run, which makes this the moment
  it stops being optional.

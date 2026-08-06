# Goals that evolve

**Date:** 2026-08-05
**Status:** accepted, not yet built
**Background:** [moving-the-engine.md](./moving-the-engine.md) §3.4 resolved this
question the cheap way and named the condition under which that resolution
expires. The condition has arrived. [editing-a-past-day.md](./editing-a-past-day.md)
finding (b) is the reason it expired earlier than expected.

This file replaces §3.4 and amends `status.md` decision 9.

---

## 0. Why this is one piece of work and not three

Three things were asked for separately: editing a habit's goal, a calendar grid
instead of a fourteen-day list, and editing a past day's goal rather than only its
entries. They share a single blocker, which is worth stating before the design:

**A window row is currently both the plan *and* the record of the plan, and it
cannot be both.**

`rebuildDay` reuses whatever window rows it finds for a date and regenerates only
when it finds none (`engine.ts:272`). That was §3.4's clever answer — no versions
table, and a past day keeps the shape it was written with. It has three
consequences that were not visible when it was chosen:

1. **A calendar grid cannot be drawn honestly.** `computeHistory` materialises
   every date it touches, from *today's* config. A month grid would mint a month
   of plans that were never the plan; a year would mint a year. This is finding
   (b), and it is why the history screen is still a fourteen-day list.
2. **A past day's goal cannot be edited at all**, by construction. The frozen row
   is the only record of the plan, so changing it destroys the fact it was
   keeping.
3. **A goal edit does not take effect today either.** *This one is live.* The
   moment the app is opened in the morning, today's windows are persisted. A
   `PATCH` then changes `habits.definition` while `rebuildDay` keeps reusing the
   stored plan — so lowering hydration from 2.5 L to 2 L leaves five windows of
   500 ml standing and only moves `progress.target`, which `resolveTarget` reads
   from the habit (`progress.ts:70`). The result is a day asking for 2.5 L and
   reporting a target of 2 L. The server does not have this bug: `updateHabit`
   calls `rebuildWindows` (`habits.ts:206`). The phone, which is now the engine,
   has no equivalent.

So the requested features are not three features. They are one change —
**separate the plan from its record** — with three surfaces on top of it.

---

## 1. The plan becomes a version, the window row becomes a cache

A habit keeps one identity forever. What it asked for is a series of versions,
each owning a contiguous run of dates.

```
habit_versions
  habit_key       TEXT     the habit this is a version of
  effective_from  TEXT     local date; owns every date >= this, until the next
  plan            TEXT     the versioned subset of the definition, as JSON
  origin          TEXT     'asserted' | 'backfilled'
  created_at      INTEGER  when the assertion was made
```

The version in effect on a date is `max(effective_from) <= date`. One indexed
lookup, and the whole of the mechanism.

**The engine needs no change.** `generateWindows` already takes a `Habit` as a
parameter, so versioning is entirely a question of *which* `Habit` gets handed to
it. `toCoreHabit(stored)` becomes `toCoreHabit(stored, versionOn(date))` and
nothing in `packages/core` is touched — no migration to its types, no new
concept in the pure layer. That seam existing already is what makes this
affordable.

Once the plan for a date has a real record, the window row stops needing to be
one. It becomes what it always looked like: **a cache of a pure function of
(log, versions).** Which is the unlock — materialising a day on read is no longer
fiction, so the calendar grid becomes drawable by the same code that draws today.

### What is versioned, and what is deliberately not

Only what the window generator reads:

| Versioned | Not versioned |
|---|---|
| `schedule` | `name`, `icon`, `color` |
| `target_value` | `reminders` |
| `step_value` | `dedupe_seconds`, `backfill_hours` |
| `unit` | `active`, `archived_at` |
| `days_of_week` | `type` — already immutable, and correctly so |

The exclusions are decisions, not oversights.

- **A rename applies retroactively**, because it is the same habit. A history
  that shows "Water" until July and "Hydration" after it is asserting there were
  two habits, which is the one thing the identity rule exists to deny.
- **`reminders` cannot apply to the past.** There is nothing to remind about a day
  that has ended, and §5 of editing-a-past-day forbids a rebuild from scheduling
  anything anyway.
- **`backfill_hours` is a policy about now**, not a fact about a day. Versioning it
  would mean an old day's editability depended on a rule you have since changed.
- **`unit` *is* versioned**, and it is the one that looks like presentation and is
  not: 2500 stored under `ml` and then read under `L` renders as "2500 L". A unit
  change is a change to what the numbers mean.

### Why not the alternatives

| Option | Verdict |
|---|---|
| Keep §3.4's frozen window row | Cannot draw a calendar, cannot edit a past goal, and is the live bug in §0.3. It was the right call when neither surface existed. |
| A new habit per goal change | What identity exists to prevent. "Walk 100 m" → "walk 1 km" → "run a half marathon" is one pursuit with a streak through it; three habits is three streaks of which two are dead. This was the user's own framing and it is correct. |
| Version the whole definition | Renames stop being retroactive, and every cosmetic edit writes a plan row. Two facts of different kinds in one record. |
| Store the plan on the event | An event says what happened, never what was asked. Days with no events would have no plan. |

---

## 2. Decisions taken 2026-08-05

Answered here rather than left open, because each one has a wrong default that
would be chosen silently.

1. **`effective_from` is a local date, never an instant.** A goal is a property of
   a day. An instant would make window generation depend on the time of day a
   goal was edited, and a day would have two plans in it.

2. **One version per distinct `effective_from`, not per edit.** The user asked for
   a row per edit; this is the one place to push back. Two versions sharing an
   effective date means one of them owns zero days — an unreachable row that
   exists only to be a bug in `ORDER BY effective_from DESC LIMIT 1`, and
   correcting a typo in a target twice would leave litter in the record forever.
   The key is `(habit_key, effective_from)` and an edit upserts. *When* the
   assertion was made is kept in `created_at`, where an audit fact belongs. What
   the consistency argument needs is a version per plan *period*, and that is
   exactly what this is.

3. **`effective_from` defaults to today.** The common edit is "from now on".
   Retroactive is available and has to be chosen, because it is an assertion
   about the past and should read as one.

4. **A version landing on date D deletes the cached window rows from D forward,
   for that habit, and lets them regenerate.** Not "and rewrites them": deleting
   is what makes the version the single record of the plan. Rows before D are
   untouched, which is the whole of "consistencia hacia el pasado". This is also
   the fix for §0.3 — today's edit finally takes effect today.

5. **A retroactive goal edit may change a streak, and the button must say so
   before it commits.** This contradicts `status.md` decision 9 ("a streak can
   never be retroactively destroyed or invented") and replaces it. The
   replacement is the rule moving-the-engine §3.1 already established: the log
   and the versions are the record, and everything else — windows, statuses,
   streaks — is a pure function of them. Asserting that Tuesday's target was
   3 L *is* asserting that Tuesday was failed. What is not acceptable is
   surprise, so the confirmation states the count: *"3 days change from done to
   missed."* Computed before the write, from the same rebuild that would perform
   it.

6. **`plan_source` on the windows table is dropped before it is built.**
   editing-a-past-day §2 designed it to record whether a plan was written while
   the day was live. With versions, that fact moves to where it belongs and gets
   sharper: `origin` on the version. `'asserted'` is a plan somebody chose;
   `'backfilled'` is a version 1 minted by an import or a seed, which is a claim
   that it was always this way — the only claim available, and therefore one that
   has to be labelled rather than assumed. A day is "reconstructed" when its
   governing version is `backfilled` *and* the day predates that version's
   `created_at`. One mechanism instead of two, and one fewer column to keep in
   step across two databases.

7. **Habit writes replicate before events drain, and are ordered.** A habit edit
   made offline that has not reached the server, followed by an event referencing
   it, gives the server an event for a habit it does not know — a 422, which
   editing-a-past-day §4 establishes as permanent divergence, because the queue
   marks the entry `rejected` and never retries. So the habit row gains
   `pending_push`, `sync.ts` sweeps those before draining the event queue, and
   the drain is blocked for a habit still waiting. The alternative — habit
   editing only while online — was rejected: it makes the phone stop being the
   writer exactly when the laptop is asleep, which is this app's normal state.

8. **The grid shows a month, navigable back to the earliest habit creation and
   never forward past today.** No arbitrary horizon. editing-a-past-day §7.3 tied
   editability to what history shows, and that stays true — the reachable set
   grows, and it grows over days that now have a real plan behind them.

9. **A quota habit occupies every day of its period in the grid.** `status.md`
   §3 left this open ("decide the rendering at the client"). A weekly gym target
   drawn as one green Monday and six blanks reads as a habit that failed six days
   a week. The period's state is drawn across the period, dimmed on the days that
   are not the window date, so it reads as a band rather than as a pass and six
   failures.

---

## 3. Habit CRUD, which is where all of this is actually reached from

`GET/POST/PATCH/DELETE /v1/habits` and `/restore` all exist on the server. They
are unreachable: `ApiClient` exposes no habit method at all, and no screen calls
one. So "no se puede editar de ninguna manera" is accurate even though the
routes have been there and tested since before the inversion.

Under phone-authoritative, the missing piece is larger than a wrapper. Today the
replication channel **carries only events** — the import writes habits, the export
returns them, and nothing pushes one *up*. A habit created on the phone has no
way to reach the server. That path has to be built, and decision 7 is its
ordering rule.

The surface:

- **Create** — type first, because it decides which fields exist; then name, unit,
  target, step, schedule, days. The type picker is also the only irreversible
  choice on the screen and should say so.
- **Edit** — the same form, with the version-bearing fields grouped and separated
  from the rest, since only that group asks for an `effective_from`. Editing a
  name must not prompt about dates.
- **Archive / restore** — archive is already never a delete, and restore already
  exists, so this is two buttons over routes that work. Archiving states what it
  keeps: *"Its history stays. You can bring it back."*
- **Delete outright** — not offered. Nothing in this system erases evidence and
  this should not be the exception.

---

## 4. Editing a past day's goal, which is the composition of the two

With versions and a month grid, this needs no new machinery: open a day, edit the
goal, `effective_from` defaults to *that day* rather than to today. The
confirmation from decision 5 does the rest.

The one thing to get right is which dates it claims. Editing Tuesday's target
sets a version effective Tuesday, which owns Wednesday onward too — up to the
next version. That is correct and it is *not* what a person expects from a screen
titled with one date. So the button says the span it will change, not the day it
was opened from: *"Ask for 2 L from Tuesday 28 July onward"*, with the end named
when a later version bounds it.

---

## 5. Defects this work must not step around

Pre-existing, and each one gets *more* reachable with a month grid than with a
fourteen-day list, because the grid generates far more past days than anything
before it has.

1. **`lastCompletedDate` returns the globally latest satisfied date**, not the
   latest before the date being generated (`engine.ts:592`). For a `periodic`
   habit, generating a past day anchors its interval on a *future* completion.
   Already listed as editing-a-past-day §8.3; a month grid makes it fire on
   almost every cell. **This is a prerequisite, not a follow-up.**
2. **`respreadWindows` stamps `satisfied_at` with `now`** — §8.4. A regenerated
   old day gets a satisfaction timestamp in the present. Pass the day's end.
3. **`toInstant` does the opposite of its own DST contract** (`status.md` §3).
   Harmless in a zone without DST, wrong in one, and a grid crossing a DST
   boundary is the first surface that would show it.
4. **`withinBackfill` uses the device timezone and a hardcoded 36**
   (`DayScreen.tsx:113`), for a value that is per habit and editable to 14 days.
   editing-a-past-day §6 already requires moving this into
   `editabilityOf(habit, localDate, profile, now)` in `day.ts`.
5. **`persist` never deletes** (`engine.ts:372`) — it upserts each window and
   leaves any row with a higher `idx` in place. Shrinking a goal from five
   windows to four leaves the fifth standing. Decision 4's delete makes this
   moot for the versioned path, but the function is called from elsewhere.
6. **The phone does not regenerate on a habit edit at all**, where the server
   does — §0.3. The asymmetry is the bug; decision 4 is the fix.

---

## 6. What this does not cover

Named so the next session does not assume it was forgotten:

- **Local reminders (phase 3).** Still the largest missing piece in the product:
  with the engine on the phone and the server demoted, nothing reminds anyone
  unless the laptop is awake. Independent of this work, and larger than it.
- **Rest days.** `POST /v1/windows/:id/skip` exists with no UI. It belongs on the
  day screen this work is already touching, and it is the difference between
  illness reading as illness and reading as failure.
- **The weekly review.** `GET /v1/summary` is built, tested, and has no screen.
- **Backup and restore.** The phone becoming the only copy makes this a launch
  requirement (moving-the-engine §3.5), and `seedProfile` still cannot import
  into an account that already exists.
- **What the chip carries (phase 4).** Five of eight stickers are unwritten
  pending that decision, and writing a sticker from the app depends on it.

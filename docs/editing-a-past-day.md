# Editing a past day

**Date:** 2026-08-04
**Status:** accepted, not yet built
**Background:** [moving-the-engine.md](./moving-the-engine.md) §3 and §4 item 7.
This is the design that item asks for, and the three findings that changed it.

---

## 0. Three things in the code that moved the design

These were found by reading, not assumed. Two of them contradict what other
documents in this folder say, and those documents are wrong rather than the code.

### (a) `backfill_hours` is not enforced on the phone at all

It lives in one place, `packages/core/src/apply/applyEvent.ts`. The server reaches
it through `logEvent` with `now: now`. The phone reaches it only through
`rebuildDay`, which calls `applyEvent` with `now: event.occurred_at` — making
`now - occurred_at === 0` by construction. Nothing on the phone's *write* path
checks it either.

**The consequence is live today.** A tap that fails to sync for 36 hours counts on
the phone permanently and is refused by the server with 422. The queue marks it
`rejected` and stops. Nothing surfaces it. That is the laptop-asleep-over-the-
weekend case that motivated the whole inversion, still open.

So the limit is not a guard on truth. It is **a replica vetoing data its writer
already accepted**, which is incoherent once the phone is the engine.

### (b) §3.4's "the window row is the version record" is not what the code does

`rebuildDay` persists windows for *any* date it is asked to compute, and
`computeHistory` calls `computeDay` for fourteen consecutive dates. Opening the
History screen on a fresh install mints and freezes fourteen days of window rows
**now, from today's config**.

The row records the plan as of the moment the day was first looked at, not as of
the day. For a phone opened daily that is approximately right. For any day the app
never saw, it is fiction wearing the costume of a record.

§3.4 should be amended to say so, and the code should make it legible (§2).

### (c) A void is not an event

It is `voided_at` set on the target row, on both sides — contradicting §3.1's
letter. **Keep the code, amend the doc.** A monotone idempotent flag is
order-independent and replay-safe, which is all §3.1's guarantee actually needs.
The asymmetry it creates is what decides §3 below.

---

## 1. What a deliberate edit looks like on the wire

Same endpoint, same batch, same queue, one optional envelope:

```jsonc
POST /v1/events
{
  "client_event_id": "…",
  "habit_key": "hydration",
  "value": 250,
  "source": "manual",
  "occurred_at": "2026-07-28T19:00:00.000Z",
  "correction": {
    "for_date":   "2026-07-28",
    "entered_at": "2026-08-04T10:12:33.000Z"
  }
}
```

Three properties, each load-bearing:

- **Presence is the authorisation.** It waives `backfill_too_old` and nothing
  else. What makes that safe is that **no automatic path can emit it**:
  `toQueuedEvent` hardcodes `source: 'nfc'` and builds no such field, the Kotlin
  spool contract has three keys, `logManual` builds no such field. A machine
  cannot produce a correction. Only a screen can.
- **`for_date` is a cross-check, not decoration.** The server recomputes
  `resolveLocalDate(occurred_at, timezone, day_start)` and rejects
  `correction_date_mismatch` if it disagrees. This turns the one bug class that
  would land an edit silently on the wrong day — phone and server disagreeing
  about timezone, still open as moving-the-engine §5 Q2 — into a loud refusal.
- **`entered_at` is the audit half.** `received_at` already exists but is the
  *drain* time, which for a correction made offline can be days late. Only the
  phone knows when the assertion was made.

### Why not the alternatives

| Option | Verdict |
|---|---|
| A distinct `source` value | Wrong axis. `source` answers *where it came from* and feeds `DELIBERATE_SOURCES` for debounce. Phase 5's web entry and a future widget would each have to surrender their provenance to say "deliberate". It also cannot carry the date cross-check. |
| The `entered_at`/`occurred_at` gap alone | **The option that most looks like it works.** A stale queued tap has exactly the same pair — that gap is precisely what `backfill_hours` already measures. A large gap cannot be the permission to have a large gap. |
| A separate endpoint | Forks the single replication channel. A correction made offline must ride the same drain, with the same idempotency and ordering. Two endpoints means two places deciding what an event means. |
| A signed or confirmed flag | Ceremony. Every request already carries a device token. A signature would only defend against the trusted writer choosing to lie, which under phone-authoritative is the definition of truth. |

### What this honestly does not do

It does not stop the user fabricating history, and for a single-user tracker
nothing should. The threat model is **accidental** fabrication: a replayed spool,
a re-imported snapshot, a drain after a long outage, clock skew, a future
automation. Against that, the requirement is that the deliberate path be
unreachable by machinery and permanent in the record. Both are met.

---

## 2. What limits still apply

- **Future dates: never valid.** `correction` waives `backfill_too_old` only;
  `future_timestamp` still fires, plus an explicit `for_date > today` rejection so
  the message can be written rather than surfacing as a skew error. This is the
  one limit that is not about trust: a window that has not opened cannot have been
  filled, and once phase 3 lands a future-dated event would cancel tomorrow's
  reminders before the day began.
- **Before the habit existed: reject.** The phone already refuses. The server does
  not, and without the same rule on both sides a pre-creation correction produces
  a day the server counts and the phone does not — permanent divergence.
- **Maximum age: none, beyond habit creation.** Argued rather than defaulted: a cap
  is a number, and a number needs a path around it, which is this feature one level
  up. The real bound is a *display* bound and is more truthful for being one — an
  edit older than the reachable history has no surface.
- **Per-day cap: none.** Capping how much may be true about a day is the tracker
  deciding it knows better than the person. Restraint belongs in the UI: one entry
  per gesture, no bulk add.
- **A day that never had a window row.** Do not refuse — that makes the day you
  most want to fix precisely the one you cannot. Do not pretend either: the phone's
  `windows` table gains `plan_source TEXT NOT NULL DEFAULT 'lived'`, set to
  `'reconstructed'` when the row is first written for a window whose `due_at` has
  already passed. It never touches arithmetic; it only lets the record say what
  kind of record it is. Excluded from the upsert's update list, or the second
  rebuild relabels it.

---

## 3. Removal

**An addition needs the envelope; a removal does not.** That looks wrong and is
not. The envelope exists to separate a deliberate act from an automatic one
producing the same wire shape — and **there is no automatic void.** Nothing emits
one except a user pressing undo. There is no ambiguity to resolve, which is why
`voidEvent` correctly has no age check today and should not gain one.

What removal needs is a delivery path, not a schema change. `undoEntry` returns
`not_found` for an entry the queue no longer holds — pruned, or imported from a
snapshot and never queued here — and falls through to a direct call needing
connectivity. For any day older than the prune horizon that is *always* the path.
`EventQueue` gains `reverse(clientEventId)`: append a void unconditionally, try to
send, queue on failure.

Audit comes free: `voided_at` **is** the assertion time, and the struck-through row
is already what the entry list renders.

One thing to write down where it will be found: **if the Health Connect Changes
API is ever adopted**, deletions there become automatic voids, the asymmetry ends,
and voids acquire the same envelope additions have.

---

## 4. Where the rebuild happens

**On the phone, in `rebuildDay`, and nowhere else.** The path is: append to the
local log → rebuild the affected date → enqueue for replication. The server's copy
updates through the ordinary drain.

The consistency argument is already true in the code rather than something to
build: **the replication channel carries only events.** The import writes habits,
events and settings — never windows. The export returns profile, habits and events
— never windows. The server's window rows are a private view; they can drift, be
regenerated, or be wrong, and none of it can reach the phone.

Two rules keep it that way:

- **The server may never veto an event the phone's engine accepted.** A 422 is not
  the replica being careful, it is permanent divergence, because the queue marks
  the entry `rejected` and never retries. The server's acceptance set must be a
  *superset* of the phone's. Today it is a strict subset — finding (a).
- **The server may never originate an event.** Phase 5's web entry is already
  specified as *proposed* events the phone absorbs. Naming this forecloses the
  obvious shortcut.

---

## 5. The two §3.3 hazards, and where each is prevented

**Hazard 1 — the unit to rebuild is `windowDateFor(habit, date)`, never the date.**
Prevented inside `rebuildDay`, so every caller inherits it; `persist()` stays
private to `engine.ts`. The site most likely to regress is the UI refresh: a day
screen shows a *date*, but a quota correction changes a window filed under the
period start and changes every other day in that period. The refresh must re-run
`computeDay` and let it resolve the window date, never patch state in place.

*Test:* with a weekly quota, correct a Wednesday two weeks back; assert the row
under that week's Monday gained fill, that no row exists for the Wednesday, and
that a different day in the same week reports the same progress.

**Hazard 2 — rebuilding must never schedule notifications.** There is no scheduler
yet, so the guard goes in *before* the hazard can exist, or phase 3 will put the
scheduling call inside `rebuildDay` because that is where the windows are.
`rebuildDay` never gains a scheduler argument, and `engine.ts` exports the one
function phase 3 is required to consume:

```ts
/** Windows a reminder may attach to. Empty for any day but the one happening now. */
export function schedulableWindows(day: TodayResponse, today: LocalDate): TodayWindow[]
```

Keyed on the date rather than on "was this a rebuild", which also gets the
legitimate case right for free: voiding a duplicate logged this morning re-opens a
window whose reminder *should* fire again.

---

## 6. The UI

The product rule is *say why, don't offer a button that fails*. The button can
exist now, so the sentence changes rather than disappears.

Each habit card on a past day becomes pressable, opening that habit's entries for
that date — each removable, plus an add control using the habit's step.

**Confirmation: none as a dialog. The button is the confirmation.** It states the
assertion in full — `Add 250 ml to Tuesday 28 July`. A modal asking "are you sure"
after a button that said "Add" is two chances to press the wrong thing; a button
that says what it will do is one chance to read it.

Three sentences replace the current "which is not built" footnote:

- always, outside the window: *"Late taps stop counting after 36 hours, so anything
  added here is recorded as a correction — dated to this day, and marked as entered
  by hand."*
- when any window is `reconstructed`: *"There is no record of what you were aiming
  for on this day. The plan shown was rebuilt from your current settings."*
- when any entry is a correction: *"Edited by hand on 4 August."*

Two defects in the current `withinBackfill` to fix while it is being touched: it
builds the day boundary in the *device's* zone rather than the profile's, and it
hardcodes 36 for a value that is per habit and editable to 14 days. The affordance
is properly per habit card, not per day.

There is no RN component test harness here — every mobile test is logic-only — so
the decision moves out of the component: `editabilityOf(habit, localDate, profile,
now)` in `day.ts`, tested in `day.test.ts`.

---

## 7. Decisions taken 2026-08-04

1. **The server stops vetoing.** `backfill_too_old` is waived for sources that can
   only originate from a device spool (`nfc`, `widget`, `notification`, `manual`)
   and kept for `api` and `shortcut`, which is what a browser, a Shortcut or a
   replay can reach. This closes finding (a). **Automatic conversion stays
   forbidden either way**: the machine never upgrades a stale tap into a
   correction; only a person does.
2. **A hand-corrected day counts toward a streak exactly like a tapped one.** The
   log is the record; a streak that quietly discounts corrections is a second,
   hidden notion of truth.
3. **The UI reaches back as far as History shows, and no further.** No date picker.
   A picker would make reconstructed plans the common case rather than the edge,
   and would sweep a year of window rows into existence on one pull-to-refresh.

---

## 8. Known defects this work must not step around

Found while designing, all pre-existing:

1. Phone and server disagree about `backfill_hours` — finding (a). Live, silent,
   produces permanently `rejected` queue entries nobody sees.
2. §3.4's version-record premise is not what the code does — finding (b).
3. **`lastCompletedDate` returns the globally latest satisfied date**, not the
   latest *before* the date being generated. For a `periodic` habit, generating a
   past day anchors the interval on a future completion. Corrections make this
   reachable far more often.
4. **`respreadWindows` stamps `satisfied_at` with `now`.** After a correction
   revives an old day, a later void writes a satisfaction timestamp far outside the
   day it belongs to. Pass the day's end instead.
5. `withinBackfill` uses the device timezone and a hardcoded 36 (§6).
6. `undoEntry` cannot reach an entry the queue no longer holds without
   connectivity (§3).
7. A void is not an event — finding (c). Amend the doc, keep the code.

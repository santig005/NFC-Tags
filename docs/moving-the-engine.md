# Moving the engine to the phone

**Date:** 2026-08-03
**Status:** plan of record
**Background:** [where-the-engine-runs.md](./where-the-engine-runs.md) is the
decision and the measurements behind it. This file is how it gets done, and the
design questions it forces answers to.

---

## 1. What actually changes

Almost nothing in `packages/`. The inversion is about **where the data lives**,
not what the code does with it.

| | Today | After |
|---|---|---|
| Habit definitions | server only | phone, replicated up |
| Event log | server; the phone's queue holds only what is unsent | phone owns the log |
| Windows | server, materialised on request | phone, materialised on the phone |
| `local_date`, `behind_by`, the sentence | `getToday()` on the server | `core` on the phone |
| Reminders | server tick → Expo → FCM | local alarms from the day's windows |
| The laptop | the truth | a replica, a backup and a big screen |

**The consequence to hold on to:** once the phone owns the log, "the laptop is
asleep" stops being a state the app has to survive. There is nothing to survive.
The dashboard is computed from data already on the device, so it is correct at
04:00 on a plane with no laptop in the country.

---

## 2. The sequence

Each phase leaves the app working. No phase requires the previous one to be
perfect, and the order is chosen so the thing that is broken today is fixed
first.

### Phase 0 — stop lying while the rest is built

Small, independent of everything else, and worth doing immediately because the
app is currently presenting Sunday as Monday.

- The staleness notice names **the day being shown**, not the clock time it was
  fetched at. A cache from 00:17 yesterday must not read as "00:17".
- Compare the cached `local_date` against the device's own local date. When they
  differ, say so plainly instead of rendering the numbers as today's.
- Refetch when the app returns to the foreground and when `day_start` is crossed
  while it is open.

### Phase 1 — the phone gets its own copy

The migration. Nothing is computed locally yet; the data simply arrives.

- Local tables for `habits`, `events` and `windows`, alongside the existing
  queue and cache.
- A one-time import of the server's habits and full event history.
- Every write still goes through the queue to the server; the local copy is
  written at the same time.

### Phase 2 — the phone computes the day

The inversion proper.

- `loadToday()` stops calling the server and calls `core` over the local tables.
- A tap updates the local log first, so the number on screen moves **before**
  any network exists.
- The server's `/today` becomes a cross-check, not a source. When the two
  disagree during this phase, the disagreement is the bug being hunted.

### Phase 3 — reminders come off the server

- Local notifications scheduled from the day's windows when the day is
  generated, cancelled on a tap.
- Inexact alarms by default — no permission prompt. See
  [where-the-engine-runs.md](./where-the-engine-runs.md) §7.2.
- The server's scheduler is demoted to the weekly digest.

### Phase 4 — the chip stops carrying a host

Once nothing on the tap path needs the server, the sticker no longer needs a
resolvable URL. This is the one that is expensive to undo, so it comes last —
and it is why the remaining stickers should stay unwritten until here.

### Phase 5 — the server becomes a replica

Backup, restore, a web page for reading and manual entry. **One writer of
truth:** anything entered on the web arrives as a proposed event the phone
absorbs, so the phone remains the only thing that decides.

---

## 3. The design questions this forces

### 3.1 History stops being immutable and becomes *derived*

[design.md](./design.md) says history is immutable and only the current day is
rebuilt. Editing past days contradicts that, so the rule has to be replaced
rather than quietly bent.

**The replacement is stronger than the original.** The *event log* is immutable
and append-only; a void is an event, and an edit to a past day is an event with
a past `occurred_at`. Everything else — windows, statuses, streaks, the calendar
— is a **pure function of the log**. Nothing is corrected in place, so nothing
can drift, and any day can be rebuilt from its events at any time.

This is what makes editing safe rather than dangerous, and it is the rule the
rest of this section depends on.

### 3.2 Streaks stay derived. Materialising them would be slower, not faster

The worry was that recomputing on every edit is expensive. It is the opposite,
and the reason is worth stating because it settles a whole class of similar
questions.

A streak is a backwards walk over `(habit_id, local_date)` — an indexed range,
capped at 400 days. Eight habits is a few thousand rows, read once when the
dashboard opens. On SQLite on a phone that is not a measurable cost.

Materialising it would mean storing a number per habit. But **editing any past
day invalidates every streak after it**, so the edit would trigger the same walk
anyway — plus an invalidation problem, plus a stored value that can disagree
with the log. It buys nothing and adds a way to be wrong.

**Rule: store only what cannot be recomputed cheaply.** That is the event log,
and the window rows (because generating them needs the habit config that was in
effect, §3.4). Everything else is computed on read.

### 3.3 Rebuilding a day, and the two things that must not happen

Editing a past day rebuilds that day's windows: regenerate from the schedule,
replay the day's non-voided events. Bounded to one day and a handful of rows.

Two hazards, both easy to miss:

1. **A `quota` window spans a period, not a day.** Editing a Tuesday inside a
   weekly gym target must rebuild the *week's* window. The unit to rebuild is
   `windowDateFor(habit, date)`, never the date itself.
2. **Rebuilding must not schedule notifications.** Reminders hang off windows.
   Rebuilding a three-day-old day must not resurrect its reminders. Only the
   current day may schedule anything.

### 3.4 Editing entries and editing goals are different features

"Edit that day" means two things with very different costs, and they should not
ship together.

**Editing entries** — adding or removing what was logged. Pure event log, and
almost free: `occurred_at` is already arbitrary. The only blocker is the 36-hour
`backfill_hours` limit, which exists to stop a stale queued tap from reviving a
missed window. A deliberate edit is not a stale tap, so it needs a path that
bypasses the limit rather than a bigger limit.

**Editing a day's goal** — "on 1 August my target was 2 L" — requires the habit
config to be time-varying, and it exposes a hazard that is already latent:

> Windows are generated from the habit's *current* config. Days already
> materialised keep the numbers they were generated with, so nothing rewrites
> itself today. But the moment a past day is **rebuilt** — which is exactly what
> editing does — it is rebuilt against today's target. Raise hydration from
> 2.5 L to 3 L, then fix a typo in last Tuesday, and last Tuesday silently
> becomes a 3 L day that was failed.

**Resolved 2026-08-03, and more cheaply than by versioning.** The stored window
row *is* the version record. What the plan was on a past day is a historical
fact, and it was written down when the day happened — so a rebuild reuses the
shape it finds and recomputes only the fill. Editing an entry changes what
happened; it cannot change what was being asked.

That gets the guarantee versioning was wanted for without a versions table, a
lookup on every generation, or migrations on both sides. The cost is a real
limit, stated rather than discovered later: **a past day's goal cannot be edited
retroactively.** The day that is wanted, `habit_versions` with an
`effective_from` is the answer and this becomes insufficient — but nobody has
asked for it, and the hole it was closing is closed.

One trap the implementation has to avoid, and which a test now guards: the
*fill* must be reset before the replay. Reusing the stored `filled_value` would
make every rebuild accumulate the log again instead of recomputing it.

### 3.5 What the laptop is for

Not "the server when it happens to be awake". Three specific jobs, none on the
critical path:

- **Backup and restore.** The phone becoming the only copy makes this a launch
  requirement, not a nicety.
- **A big screen** for history and bulk edits that are miserable on a phone.
- **The weekly digest**, which is the one thing genuinely better computed
  somewhere that is awake on a schedule.

---

## 4. What is missing from the product, in order

Ordered by whether something else depends on it, not by size.

| # | Thing | Notes |
|---|---|---|
| 1 | Honest staleness (phase 0) | The app currently misreports the day |
| 2 | Day computed locally (phases 1–2) | Everything below reads better once this lands |
| 3 | Distinguish "did not apply" from "no record" | The calendar reports days the server was asleep as `none`, and streaks count them as broken. A data lie, not a UI gap |
| 4 | Versioned habit config | Blocks 5 and 7 |
| 5 | Habit CRUD in the app | Create, rename, retarget, archive with confirmation, restore. The server already has the routes; `ApiClient` does not expose them and no screen uses them |
| 6 | History screen | `GET /v1/calendar` exists and nothing calls it |
| 7 | Editing a past day's entries | Needs a deliberate-edit path around `backfill_hours` |
| 8 | Rest days / skip | `POST /v1/windows/:id/skip` exists with no UI. The escape hatch that stops illness and travel from reading as failure |
| 9 | Local reminders (phase 3) | |
| 10 | Health Connect write | Idempotent by `client_event_id`, already proven |
| 11 | Weekly review | `GET /v1/summary` exists with no screen |
| 12 | Widget / quick tile | Logging without opening the app, for habits with no sticker in reach |
| 13 | Notification actions | "Logged it" from the notification itself |
| 14 | Health Connect read | Sleep and exercise closing windows with no tap. Needs the `health` event source and a decision on authority |

---

## 5. Open questions

1. **Is a day all-or-nothing?** Today a day counts only when every window was
   satisfied, so 2 L of 2.5 L reads as a broken streak. Defensible, and harsh
   enough to be worth revisiting deliberately rather than by accident.
2. **Whose timezone?** It lives on the server today. Once the phone is the
   engine the phone knows better — but a day should not silently re-file itself
   because someone got on a plane.
3. **Does a sensor-derived completion outrank a deliberate tap?** (§14 above.)
4. **What does the web do when it disagrees with the phone?** Proposed events
   are the plan; the conflict rule still needs writing.

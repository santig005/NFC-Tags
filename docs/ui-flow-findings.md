# What the app can do, and what it gets wrong doing it

**Date:** 2026-08-10
**Status:** findings, not yet fixed
**Method:** the phone's own engine replayed over a snapshot captured from the
live server, plus direct inspection of the server's database and `/v1/today`.

This file is the input to the next iteration. It lists every flow the app
theoretically offers, then the defects the exercised ones turned up, each with a
root cause rather than a symptom. Section 4 is the part that is not a bug list:
places where the same fact is computed twice and the two copies have already
drifted.

The build measured is the release APK installed on 2026-08-06, which is two
commits behind `HEAD`; both are reminder scheduling and neither touches anything
below. Findings 1–6 were reproduced against `HEAD`'s sources in Node, so they are
statements about the current tree, not about the installed binary.

---

## 1. The surface, as an inventory

Written before testing, from the screens rather than from memory, so that the
flows nobody thought to try are visible as gaps.

**Today** — read the headline (`n of m done`); read a habit's sentence and strip;
press the log pill on an open card, which fills in the amount the current window
still expects; open a habit; pull to refresh; watch the minute tick move the
`now` marker; cross a day boundary with the screen open; come back from
background and have it resync.

**A habit's screen** — log one; log a custom amount; undo any entry via its `×`;
read the day's entries with their source badge; see a voided entry struck
through; refresh.

**History** — walk months back and forward; open any day.

**A past day** — read every habit's state for that day; open its entry list;
add or remove an entry for it; edit the goal that governed it.

**Habits** — list active and archived; create one (type first, and irreversible);
edit name, icon, unit, target, step, schedule, days; choose an `effective_from`;
archive and restore.

**Stickers** — list tags, copy a URL, see when each was last tapped.

**Settings** — server address, device token, tag origin; diagnostics with the
startup stopwatch, the trace panel and the sync panel.

**Not reachable from anywhere** — skipping a window (`POST /v1/windows/:id/skip`
exists and has no button), the weekly summary (`GET /v1/summary`, built and
tested, no screen), snooze, writing a sticker from the app, and backup/restore.

**The states worth forcing, which are not features** — server unreachable while
logging; a queued entry undone before it drains; two entries logged inside the
debounce window; an amount larger than the whole goal; a correction dated to a
day that has not happened; a goal edit made offline followed immediately by a tap
against it.

---

## 2. What was exercised

The engine flows, over a snapshot of eight habits, thirty-seven events and ten
versions taken from the running server: computing today, undoing an entry,
editing a goal after the day was already materialised, editing a goal so the
window count shrinks, correcting a past day, and drawing a month of history.

The on-screen flows — navigation, loading states, what the strip actually looks
like — are **not** covered here. The device dropped its wireless debugging
session partway through and the visual pass is still owed.

---

## 3. Findings

### 3.1 The phone and the server disagree about what a shrunk goal leaves behind

Lowering a `count` habit's goal from 2.5 L to 2 L takes it from five windows to
four. The two engines then do different things with the fifth, and **both are
doing what they were designed to do**:

- The server marks it `skipped` and keeps the row (`services/habits.ts`,
  `rebuildWindows`). The reason is written down and is a good one: reminders
  already sent reference that row, and a skipped window never counts against a
  streak.
- The phone deletes it. `upsertVersion` drops every cached window from the
  version's effective date forward, which is goals-that-evolve decision 4 — the
  version is meant to be the *single* record of the plan, so a surviving cached
  row would be a second one.

Measured on the live account, for the same day: the server answers
`windows_satisfied 2 / windows_total 5` with `target 2000`, where the five
windows' `expected_value` sums to 2500. The phone answers `2/4` summing to 2000.

The phone is the one on screen, so what a person sees is right. Everything still
driven by the server sees the other day: the reminder scheduler, the web landing
page a tap opens, and the weekly summary. It also means the server's own
`/v1/today` reports a target that its own windows contradict.

Worse, the disagreement cannot converge. The snapshot carries habits, versions
and events — never windows — and the phone's rebuild has no way to *represent* a
skipped window at all (see 3.5). Nothing in the system will notice.

**Root cause.** Decision 4 was implemented on the phone and never applied to the
server, and the two rationales were never reconciled. The server's argument
(don't orphan a reminder's referent) and the phone's (one record of the plan) are
both correct and mutually exclusive as stated. This needs a decision, not a
patch.

### 3.2 The strip cannot show any change smaller than a whole window

`fillOf` in `components/DayStrip.tsx` maps a window to one of five appearances by
`status`, with a single extra bucket for "pending and partly filled". A window
holding 100 ml and a window holding 490 ml of an expected 500 render identically.

So logging or undoing an amount that does not cross a window's status boundary
leaves the strip **pixel-identical**, while the sentence above it changes. The
day's numbers moved and the picture of the day did not.

This is the likeliest explanation of the original report — undoing an entry and
seeing the bar unchanged — and it is not a bug in the undo path, which is
correct (3.3 is the part of it that is wrong).

**Root cause.** A deliberate decision, taken for a good reason and taken too far.
The comment argues that a partly filled window must not be drawn as a fraction of
its own width, because the width already means time and one bar cannot carry two
scales. That is right. It does not follow that fill must be discarded — it needs
a second visual dimension (inset height, a fill line) rather than a wider or
narrower segment.

### 3.3 Undo removes the fill from a window unrelated to when it happened

Undoing an entry made at 20:57 emptied the window covering **10:15–13:30**, and
flipped that window from `satisfied` to `missed`. A window in the settled past
changed state because of an entry made in the evening.

**Root cause.** `allocate` fills windows in index order and reads `occurred_at`
only to stamp `satisfied_at` — the gap already recorded in `status.md` as
"Backfill does not honour `occurred_at`". It is invisible for a tap that lands
inside its own window, and it becomes visible the moment anything is taken back,
because the fill comes out of wherever the cascade happened to put it.

This is listed in `status.md` as needing a decision rather than a patch, because
fixing it changes cascade semantics. It should be promoted: it is no longer a
theoretical wrongness about "I did this at 3pm", it is what makes undo behave
unpredictably on any habit with more than one window.

### 3.4 A goal edit can silently invent a streak, with no count shown

goals-that-evolve decision 5 permits a retroactive edit to change a streak, on
one condition: the button states the count first — *"3 days change from done to
missed."* — computed before the write.

`HabitFormScreen` implements the *span* half of §4 correctly (the button reads
"Ask for this from <date> onward") and carries a generic caution that an edit
"can change whether those days count as done". It never computes or shows the
count.

Reproduced: lowering today's goal so that what was already logged now meets it
took the habit's streak from 0 to 1, presented as an ordinary save.

**Root cause.** Not implemented. The rebuild that would produce the number is the
same one the save performs, so the count is available; nothing calls for it.

### 3.5 The phone cannot represent a skipped window

`rebuildDay` resets every window to `filled_value: 0, status: 'pending'` before
replaying, and `storedWindows` reads back only the *shape* — `idx`, `opens_at`,
`due_at`, `expected_value`. Status is deliberately not read back, because
trusting it would make a rebuild accumulate instead of recompute.

The consequence is that `skipped` cannot survive on the phone. Nothing local ever
writes it, the snapshot does not carry windows, and any rebuild would erase it
anyway. Meanwhile `computeStreak` counts `skipped` as complete — so the two
engines compute different streaks for any day containing one.

Latent today only because there is no skip button. It stops being latent the
moment the escape hatch gets its surface, which goals-that-evolve §6 already
names as belonging on the day screen.

**Root cause.** A skip is a *fact about a day* — the same kind of thing as a
version or an event — and it is being stored in the derived cache. Rebuilding
correctly discards it, exactly as designed. It needs its own record.

### 3.6 Drawing history writes to the table that anchors future generation

`computeHistory` calls `computeDay` per date, which calls `rebuildDay`, which
persists. Drawing ten days minted 111 window rows from an empty cache; a month
grid mints proportionally more.

That is the intended caching behaviour. What makes it a hazard is that
`lastCompletedDate` reads the same table to find a `periodic` habit's anchor. So
which days a person happened to *browse* becomes an input to how a later day is
generated.

**Root cause.** The cache and the anchor source are the same table. Harmless
right now because no `periodic` habit exists on the account; it will surface as
"the bedsheet reminder depends on whether I scrolled back through July".

---

## 4. The same fact, computed twice

The request behind this pass was partly about abstractions — things that ought to
be shared and are not. These are the ones found, ordered by how far they have
already drifted.

1. **`formatQuantity` is written three times.** It is exported from
   `packages/core/src/message.ts`, and both `TodayScreen.tsx` and
   `HabitScreen.tsx` define their own private, byte-identical copies rather than
   importing it. The core one is what the server's sentence is built with — so
   the app currently renders "1.5 L" through a copy that merely happens to agree
   with the sentence printed next to it.

2. **Materialising a day exists twice and now disagrees** — 3.1. The phone
   replays the log; the server mutates rows as taps arrive. `engine.test.ts`
   exists precisely to hold them to each other, but it compares against a
   *captured fixture*, so it can only catch drift that predates the capture. It
   did not catch this. A differential run against a live snapshot catches it in
   seconds and is worth having as a test.

3. **Habit state → colour is decided in three places.** `tickColour` and
   `messageStyle` in `TodayScreen.tsx`, and `fillOf` in `DayStrip.tsx`, each map
   a state to an appearance with their own rules. The ribbon, the message and the
   strip are three renderings of one fact.

4. **Two definitions of "the day's total".** `loggedTotal` in `engine.ts` and
   `services/logged.ts` on the server. Decision 13 exists to make the server's a
   single source; the phone quietly has a second one.

---

## 5. Still owed

The on-device visual pass: navigation, loading and error states, what the strip
looks like at each status, the offline flows, and the debounce window. The
engine-level findings above are independent of it, but 3.2 in particular deserves
confirmation with eyes rather than by reading `fillOf`.

# What the engine gets wrong

**Date:** 2026-08-16
**Status:** findings. §2.3, §2.4 and §2.5 are **FIXED** (2026-08-17, by merging the
two reminder rule sets); everything else stands.
**Method:** every source and test file in `packages/core/src/` read directly, and
the DST and arithmetic claims **verified by execution** against
`packages/core/dist` rather than by reading. Printed output is quoted where it
is the evidence.

Companion to [what-the-app-looks-like.md](./what-the-app-looks-like.md) and
[what-two-engines-cost.md](./what-two-engines-cost.md).

Everything here lives in `packages/core`, which
[retiring-the-server.md](./retiring-the-server.md) **keeps**. None of it is
fixed, changed or made worse by deleting the server. Where the server was the
only caller of a defective path, that is said so explicitly.

**First, the claim that holds.** `packages/core`'s purity is real: no `Date.now`,
no `new Date()` without an explicit argument, no `process.env`, no `Math.random`,
no I/O, and no non-type imports. Every `Intl.DateTimeFormat` is constructed with
an explicit locale, an explicit `timeZone` and `hourCycle: 'h23'`, so ambient
locale cannot leak in. The one soft spot is the module-level `formatterCache`
(`time.ts:26-45`) — shared mutable state, benign, but not literally "no state".

---

## 1. `time.ts` — both DST contracts are false, and the sign of the offset decides how

`toInstant` (`time.ts:116-142`) has no explicit gap or ambiguity policy. Whichever
of two candidates survives falls out of the arithmetic at line 141, and that is
offset-sign dependent. Actual printed output:

```
Spring forward — Europe/Madrid 2026-03-29, 02:00 -> 03:00 (02:30 does not exist)
  toInstant(2026-03-29 02:30) = 1774744200000 | local 01:30 GMT+01:00

Autumn back — Europe/Madrid 2026-10-25, 03:00 -> 02:00 (02:30 happens twice)
  first  occurrence (CEST, +02:00) = 1792888200000
  second occurrence (CET,  +01:00) = 1792891800000
  toInstant(2026-10-25 02:30)      = 1792891800000   <- the second

Other zones
  America/New_York   2026-03-08 02:30 -> 03:30 GMT-04:00   (forward, as documented)
  Australia/Sydney   2026-10-04 02:30 -> 01:30 GMT+10:00   (backward)
  Australia/Sydney   2026-04-05 02:30 -> the second occurrence
```

| | contract (`time.ts:123-125`) | positive offsets (Madrid, Sydney) | negative offsets (New York, LA) |
|---|---|---|---|
| nonexistent time | shift **forward** past the gap | shifted **backward** — 02:30 → 01:30, an hour *before* the gap, colliding with the real 01:30 | forward ✓ |
| ambiguous time | resolve to the **first** occurrence | resolves to the **second**, an hour late | first ✓ |

**Why it stayed invisible.** Every timezone test in the suite uses
`America/Bogota` (no DST) or `America/New_York` (negative offset) —
`time.test.ts:53-64` asserts exactly the two contracts that are false, and passes,
because New York is the sign for which the accidental behaviour happens to match.
No positive-offset zone appears anywhere in the suite.

Inert in a zone without DST. Wrong in one, and identical whether the engine runs
on a phone or a server — so it is not something the deletion touches.

**Also surfaced, and unrelated to DST:** `addDays` (`time.ts:174-178`),
`daysBetween` (`:181-187`) and `weekdayOf` (`:190-194`) pass a raw year into
`Date.UTC`, which maps years 0–99 to 1900+, so `addDays("0099-12-31", 1)` returns
`2000-01-01`; and `formatLocalDate` (`:144-147`) pads month and day but not the
year. Everything else executed correctly: half-hour and 45-minute offsets
(Kolkata, Kathmandu), `+14:00`, `-09:30`, all year boundaries, `resolveLocalDate`
with a `04:00` day start in all four directions, `24:00`, and negative instants.

---

## 2. Grave

### 2.1 A `limit` habit reports its whole ceiling as a shortfall
`progress.ts:40-47` sums `expected_value - filled_value` over every expired open
window with no exclusion for `limit`, whose `expected_value` is a ceiling
(`windows/generate.ts:243` sets it; `:241` comments that nothing satisfies the
window by filling it).

```
caffeine (max_value 2), drank 0, evaluated after the day closed:
  {"done":0,"target":2,"behind_by":2,"remaining":2}
  message -> "0 cups of 2 cups · 2 cups behind"
```

Someone who succeeded perfectly at drinking no coffee is told they are two cups
behind, and `remaining: 2` reads as an outstanding debt. Both numbers reach the
person through `buildProgressMessage`.

**Latent wherever no `limit` habit exists**, which includes every profile in the
repository — the type is currently unused in practice, and a ceiling is easy to
model as a `deadline` instead without noticing the difference.

### 2.2 `at:` reminders resolve against `today`, not against the window's own day
`reminders.ts:128` and `schedule.ts:118` both do `toInstant(today/localDate, …)`.
For a window that rolls past midnight, both fire on the wrong calendar day.

```
deadline { opens_at 22:00, due_at 01:00 }, reminders.at = ['00:30']
window opens 22:00 on the 28th, due 01:00 on the 29th
  evaluate at 00:30 on the 29th (the intended moment) -> null
  evaluate at 00:30 on the 28th (21.5h before it opens) -> FIRES
  planReminders on the 28th -> one alarm at 00:30 on the 28th
```

Roughly a day early, and never at the configured moment. **Latent on the current
account** — no habit's window crosses midnight today.

### 2.3 Only the first `at:` reminder ever fires, for any schema-valid habit — **FIXED**
`reminders.ts:88-92`: `effectiveMaxPerWindow` falls back to
`config.offsets_minutes.length` — the wrong array when `config.at` is in use.
`reminderConfigSchema` (`packages/schemas/src/habit.ts:86`) gives
`offsets_minutes` a `.default([0])`, so any habit built through the schema with
`at: [...]` and no explicit `max_per_window` gets `maxPerWindow = 1`.

```
reminders = { at: ['12:00','18:00','21:00'], offsets_minutes: [0] }  // schema default
  reminders_sent=0, now 12:00 -> FIRES
  reminders_sent=1, now 18:00 -> null
  reminders_sent=2, now 21:00 -> null
planReminders, same habit -> all three alarms
```

Every test in `reminders.absolute.test.ts` dodges this by passing the
out-of-contract `offsets_minutes: []` *and* an explicit `max_per_window`.

**Server-side path only** (`evaluateReminders`), so it dies with the scheduler —
but see §2.4, because the two engines disagreeing about this is the live half.

**Fixed** by the merge: the cap is measured against whichever schedule is in use,
so `at`'s length answers for a habit configured with `at`.

### 2.4 `planReminders` and `evaluateReminders` disagree about the same window, four ways — **FIXED**
Not a port and its adapter — one decision forked in two. Verified by running both
over identical input:

1. **Offsets are not sorted before the cap.** `schedule.ts:123` slices the raw
   array; `reminders.ts:108` sorts first.
   ```
   offsets [30, -60], max_per_window 1, window due 21:30
     planReminders   -> 22:00, "overdue"
     evaluate 20:30  -> FIRES, offset -60, "due_soon"
   ```
2. **`respect_quiet_hours: false` is ignored by the planner.** `schedule.ts:83`
   applies `isQuiet` unconditionally; `reminders.ts:72` honours the flag.
3. **`window.reminders_sent` is ignored by the planner** (`schedule.ts:74-93`
   never reads it), so a mid-day replan re-registers alarms that already fired.
4. **`auto_mute_after_ignored` does not exist in the planner** —
   `PlanRemindersOptions` has no `ignoredStreak`, so a habit the server has
   auto-muted keeps its full alarm set on the phone.

**Fixed** for all four, but read the fourth narrowly: the rule is in the shared
set and `planReminders` takes an `ignoredStreak`, and **the phone does not yet
supply one.** Working it out means replaying every window nudge of the past
against the log to see which produced an event — the same trick `lastQuotaNudge`
uses, over a great deal more ground. Nothing configures
`auto_mute_after_ignored` today, which is why it is recorded rather than built.

The phone uses `planReminders`. **Merging the two is a prerequisite for deleting
the server**, recorded in [retiring-the-server.md](./retiring-the-server.md) §4.

**Fixed** on 2026-08-17. There is one rule set now — `reminderCandidates` in
`schedule.ts` — and each side only decides *which* of the candidates applies to
it: a plan keeps the future, a tick keeps the one its cursor points at.
`reminders.agreement.test.ts` runs both over the same habit and windows, in both
directions, and is what stops this recurring. The one rule that stays asymmetric
is `max_per_day`, which a plan can only count at its front and a tick can only
count as they go out; the test says so explicitly rather than leaving it to be
rediscovered.

### 2.5 Quota habits get essentially no useful reminders from `planReminders` — **FIXED**
`schedule.ts` has no quota branch. A quota window is filed under the period start
(`generate.ts:126-142`), so the `localDate !== today` guard at `schedule.ts:66`
returns `[]` on six days in seven; on the seventh, the single offset lands on the
window's `due_at`, which is the **end of the period**.

```
quota window local_date 2026-07-27, due 2026-08-03T05:00Z
  plan on Monday  -> one alarm at 2026-08-03T05:00Z   (after the week is over)
  plan on Tuesday -> []
  evaluate Monday 18:00 -> {"reason":"quota_pace","suggested_value":1}
```

`evaluateReminders` nudges daily with slack-based pacing; the phone gets one
alarm the moment the period expires. A habit configured with an explicit `at:`
escapes this by accident, which is easy to do and hides the gap.

**Fixed** on 2026-08-17: the quota branch is part of the shared rule set, so a
plan anchors one nudge a day at a realistic hour and spaces them by the pace's
own interval. Two things about it are worth carrying forward.

The phone's `windowsOf` was stamping today's date on every window, which for a
quota is the period start, so the pace was measuring a week that began today —
fixed with it.

And the spacing needs `lastNudgeAt`, which the phone has no record of: an alarm
is handed to the system and fires with nothing of ours awake to write it down. It
derives the answer instead, replaying the same rules over the log day by day
through the period (`apps/mobile/src/reminders.ts`, `lastQuotaNudge`). Derived
rather than stored so that it cannot drift from the log and cannot be left out of
a backup. The one assumption it makes is that a nudge the rules called for was
delivered, which is wrong only on a day nothing of ours ran at all — and then that
day's nudge is lost rather than deferred.

### 2.6 `MAX_WINDOWS_PER_DAY` silently loads the overflow into the last window
`windows/generate.ts:181-195`. `count` is clamped to 48 at line 181, but line 188
still computes the last expectation as `target - step * (count - 1)`.

```
  target=100,  step=1 : n=48, sum=100,  first=1, last=53
  target=1000, step=7 : n=48, sum=1000, first=7, last=671
```

The sum is right, so nothing looks wrong at day end — but the final window
demands 671 when the step is 7, and the moment it expires `behind_by` reports 671
and the notification's `suggested_value` says 671. No test exercises the cap.

### 2.7 After a multi-hour outage, nothing fires at all
`reminders.ts:62,137`: a reminder is eligible only inside
`[fireAt, fireAt + 60min]`. The module's own doc (`reminders.ts:5-13`) promises
that a scheduler down all afternoon "fires one, for the window that still
deserves action, and the shortfall is carried in the message". It fires zero.

```
hydration, offsets [0], down since 09:00, nothing ever sent:
  back at 11:00 -> null   13:30 -> null
  back at 15:00 -> fires  (coincidence: 14:48 is within 60 min)
  back at 16:00 -> null   19:00 -> null
```

Whether recovery produces anything depends on whether the restart lands within
60 minutes of some window's due time. `reminders.test.ts:70` locks in the
single-window case and never tests recovery with several expired windows — the
scenario the doc describes. **Server-side path**, so it dies with the scheduler;
recorded because the same 60-minute rule is the one a phone-side sweep will
inherit.

---

## 3. Medium

- **`countApplicableDays` counts from `today` even when the period has not
  started** (`quota.ts:56` passes `today` instead of `max(today, window.local_date)`).
  A pre-generated future window reports `{"days_remaining":20}` for a 7-day week.
  The stale-past direction is handled correctly.
- **`auto_mute_after_ignored` can *raise* a `max_per_window` of `0`**
  (`reminders.ts:88-92` returns a hard `1`). `habit.ts:87` explicitly permits `0`
  via `.min(0)`, so muting can turn reminders on. **FIXED** 2026-08-17 — it lowers
  the cap now and can never lift it.
- **An empty `days_of_week` array disables a habit forever, silently.**
  `windows/generate.ts:94-99` uses a truthiness check, so `[]` matches nothing on
  every date. The schema's `.min(1)` protects the create path only; anything
  reconstructed from storage generates no windows, ever, with no error.
- **`summariseWeek` calls a week with zero opportunities "dormant" *and*
  "urgent"** (`summary.ts:97-113`) — the zero case is handled in `describe` at
  line 135, after `classify` has run. A weekday-only habit in a week of holidays
  raises an urgent flag whose own message says the habit did not apply.
- **A previous week with zero opportunities is reported as a first week**
  (`summary.ts:76` → `classify` returns `'new'` at `:102`). Week five is
  announced as the first.
- **`goal_met` fires for `limit` habits** (`achievements.ts:96-103` tests only
  `progress.remaining === 0`). For a ceiling that is true *at* the limit:
  ```
  "no cigarettes" (max_value 0), first cigarette logged
    -> [{code: goal_met, detail: "0 cigarette — target reached."}, {first_log}]
    message: "0 cigarettes of 0 cigarettes · done for today"
  ```
  `achievements.ts:100` also concatenates `progress.unit` raw instead of going
  through `formatQuantity`, so it is the only unpluralised quantity in the tree.
- **`suggested_value` is rounded on one path and not the other** —
  `schedule.ts:152-156` rounds, `reminders.ts:147-150` does not. For
  `expected 2.5, filled 2.1`: `0.3999999999999999` versus `0.4`. Both go to the
  client raw, and a notification action logs exactly that number. **FIXED**
  2026-08-17 — one rule set, so one number. It is the rounded one, and a window
  with nothing outstanding now says `null` rather than `0`, which is what a
  ceiling already past its limit means.
- **The `round(x*1e6)/1e6` helper is duplicated six times at three precisions** —
  `applyEvent.ts:189`, `progress.ts:77`, `schedule.ts:155`, `generate.ts:284` at
  `1e6`; `summary.ts:163` at `1e4`; `message.ts:135` at `1e2`; `reminders.ts` has
  none. In `distributedWindows` it is applied only to the last window's remainder
  (`generate.ts:188`), never to the sum, so the stated invariant "the expected
  values always sum to exactly `target`" is false for fractional steps:
  `target 0.3, step 0.1 → sum 0.30000000000000004`.
- **Schema gaps that let unsatisfiable configs validate.** `habit.ts:194-203`
  caps `target_count` but never checks it against `days_of_week`, so a
  weekend-only quota of 3 validates and then reports `urgency: "lost"` from
  Monday of every week forever. `habit.ts:47` allows `grace_minutes` up to 720
  with no check against the spacing of `times`, so `['08:00','08:30']` with
  `grace_minutes: 120` produces overlapping windows.
- **Debounce default and scope contradict the schema and the doc.**
  `applyEvent.ts:26` sets `60`; `habit.ts:142` defaults to `10`; `types.ts:129`
  still documents "Defaults to 60". And `types.ts:128` says the window is for
  `nfc` events only, but `isBouncedRead` (`applyEvent.ts:72`) excludes only
  `DELIBERATE_SOURCES` — so `shortcut` and `api` events **are** debounced, and two
  deliberate iOS-Shortcut logs inside the window are swallowed.

---

## 4. Cosmetic

- **`formatQuantity` mixes units, worse than previously recorded.**
  `message.ts:57-61` promotes at `>= 1000` on the raw value while `trim`
  (`:134-136`) rounds to 2 dp, so `formatQuantity(999.996,'ml') = "1000 ml"` and
  the sentence reads `"1000 ml of 2.5 L · on track"` — the two halves disagree
  about the unit *and* the magnitude. `"500 ml of 2.5 L"` is asserted as correct
  in `message.test.ts:82`. The check is case-sensitive (`'mL'` is not promoted)
  and does not cover `'l'`.
- `trim` loses a cent on binary-inexact halves: `formatQuantity(1.005,'kg') = "1 kg"`.
- `describe` prints unclamped counts (`rateOf` clamps to 1 at `summary.ts:94`, the
  headline does not): `"5 of 3 days, up from 1."`
- `rateOf` has no lower clamp, so a negative `achieved` yields a negative rate.
- `periodicWindows` ignores `dayStart` (`generate.ts:271` hardcodes `'00:00'`)
  while `limitWindows` honours it — a `periodic` window closes at calendar
  midnight for a user whose day starts at 04:00.
- `quotaNudge` uses `config.at?.[0]` unsorted (`reminders.ts:186`) while
  `windowReminder` sorts, so `at: ['20:00','05:30']` anchors at 20:00. **FIXED**
  2026-08-17 with the merge — both read the same array through `sortedTimes`.

---

## 5. The tests that would have caught these

Covered well: window generation per kind, the `periodic` anchoring guard, quota
period filing including non-Monday weeks and monthly rollover, the cascade and
surplus in `applyEvent`, message pluralisation, the summary trend matrix.

| Missing test | Catches |
|---|---|
| `toInstant` at 02:30 on both DST dates in **a positive-offset zone** | §1, both contracts |
| `computeProgress` for a `limit` habit with `now` **after** `due_at` — `progress.test.ts:149` uses a time before the window expires | §2.1 |
| An `at:` reminder on a window that rolls past midnight | §2.2 |
| `evaluateReminders` with a **schema-parsed** config: `at: [...]`, `offsets_minutes` left to its default, no `max_per_window` | §2.3 |
| `planReminders` and `evaluateReminders` over the *same* habit and windows, asserting they agree on instant and reason | §2.4, §2.5 |
| `planReminders` with `reminders_sent > 0`, and with `respect_quiet_hours: false` | §2.4 |
| `generateWindows` with `target/step > 48`, asserting no window exceeds the step | §2.6 |
| `evaluateReminders` after a simulated four-hour outage with three expired windows, asserting exactly one fires | §2.7 |
| `computeQuotaPace` for a **future** period window | §3 |
| `generateWindows` with `days_of_week: []` | §3 |
| `summariseWeek` with `current.opportunities === 0`, and with `previous.opportunities === 0` | §3 |
| `evaluateAchievements` for a `limit` habit at its ceiling, and for `max_value: 0` | §3 |
| A property test: for any `target`/`step`, `sum(expected_value) === target` — `generate.test.ts:42` only checks the integer case | §3 |

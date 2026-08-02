# System design

**Date:** 2026-07-28
**Status:** agreed proposal, implementation in progress
**Background:** [research.md](./research.md)

---

## 0. Principles

1. **Android-first, iOS-ready.** Development and testing happen on Android, but no domain or API decision assumes it. Platform-specific code lives only in `apps/mobile` and behind an ingest adapter.
2. **The tag is dumb.** It carries an opaque identifier and nothing else — no secrets, no configuration, not even the habit name. All meaning lives server-side, so a sticker can be reassigned from one habit to another without rewriting the chip.
3. **Nothing personal in the code.** Tags, schedules and goals are runtime data. The repository can be public from the first commit.
4. **The server owns state; the device owns timely delivery.** The backend computes "you are one serving behind"; the device guarantees the reminder fires even without connectivity.
5. **A tap is never lost.** All ingest is idempotent and queueable. No network means store locally and retry.
6. **NFC is one input, not the only input.** Manual entry, notification actions and widgets are first-class, because the tag is not always within reach.
7. **Silence is a feature.** A reminder system that becomes noise gets uninstalled. Rate limits and auto-muting are designed in, not patched on.

---

## 1. Domain model

### 1.1 Entities

```
User ──< Device
  │
  ├──< Habit ──< Window ──< Event
  │                ▲          │
  └──< Tag ────────┴──────────┘
        └──< TagBinding (tag × user → habit)
```

### 1.2 `User`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `timezone` | IANA string | **Critical.** All window math happens in the user's local time, never UTC. |
| `day_start` | time | When the day "begins" for streak purposes. Default `04:00`, so staying up past midnight does not break yesterday's streak. |
| `quiet_hours` | `{from, to}` | No notifications in this range unless `force: true` |
| `created_at` | timestamptz | |

### 1.3 `Device`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `user_id` | uuid | |
| `platform` | `android \| ios \| web` | |
| `push_token` | string? | Expo push token (wraps FCM and APNs) |
| `label` | string | |
| `last_seen_at` | timestamptz | |

Exists for two reasons: push targeting, and resolving **shared tags** — the same physical sticker routing to a different account depending on which phone tapped it, the same way Home Assistant uses `device_id`.

### 1.4 `Habit`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `user_id` | uuid | |
| `key` | slug | `hydration`, `wind-down`. Stable and usable from automations |
| `name`, `icon`, `color` | | presentation |
| `type` | enum | see 1.5 |
| `unit` | string? | `ml`, `dose`, `times`, `null` |
| `target_value` | number? | daily goal |
| `step_value` | number? | how much one tap contributes |
| `schedule` | jsonb | see 1.6 |
| `reminders` | jsonb | see §3 |
| `dedupe_seconds` | int | default `60`. Anti double-tap window — **applies to `nfc` events only** (see §4.2) |
| `backfill_hours` | int | default `36`. How far back a manual entry may revive a missed window |
| `days_of_week` | int[] | `[1..7]`, defaults to all |
| `active` | bool | |
| `archived_at` | timestamptz? | Never hard-deleted — it would break history |

### 1.5 Habit types

| `type` | Semantics | Example |
|---|---|---|
| `count` | Accumulates toward a daily goal, spread across windows | Hydration: 2500 ml in 500 ml steps |
| `deadline` | A single event that must happen before a time | Wind-down routine before 21:30 |
| `fixed_times` | One or more events at specific times | Medication at 08:00 and 20:00 |
| `limit` | Counts toward a **ceiling**; warns on approach, not on absence | Caffeine, max 2 |
| `periodic` | Every N days, no fixed time | Change bedsheets weekly |
| `quota` | N times within a period, on no particular days | Gym three times a week |

All six share `Event` and `Window`. Only the window generator and the success condition differ, which keeps the core small.

`quota` is the one that breaks the day-scoped mould: its window spans the whole period and is filed under the period's first day, so a lookup for "today" still finds this week's window. See §2.4.

### 1.6 `schedule` (jsonb, discriminated by `type`)

```jsonc
// count
{ "kind": "distributed", "start": "07:00", "end": "20:00", "carry_over": true }

// deadline
{ "kind": "deadline", "opens_at": "20:00", "due_at": "21:30" }

// fixed_times
{ "kind": "fixed_times", "times": ["08:00", "20:00"], "grace_minutes": 60 }

// limit
{ "kind": "limit", "max_value": 2, "window": "day" }

// periodic
{ "kind": "periodic", "every_days": 7, "preferred_time": "10:00" }

// quota
{ "kind": "quota", "period": "week", "target_count": 3, "preferred_time": "18:00" }
```

`start` also accepts the symbolic value `"wake"`, resolved against `user.day_start` or the first event of the day. This lets windows shift on late mornings instead of being born already expired.

### 1.7 `Window` — the central piece

A window is *one concrete opportunity to comply*. Windows are **materialised** by a daily job that runs at each user's `day_start` in their timezone.

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `user_id`, `habit_id` | uuid | |
| `local_date` | date | The user's local date; all "today" queries go through this |
| `index` | int | 0..n-1 within the day |
| `opens_at`, `due_at` | timestamptz | Resolved absolute instants |
| `expected_value` | number? | |
| `filled_value` | number | Accumulated from events |
| `status` | `pending \| satisfied \| missed \| skipped` | |
| `satisfied_at` | timestamptz? | |
| `reminders_sent` | int | Feeds the anti-noise limits |

**Why materialise rather than compute on the fly:** the scheduler needs a cheap query (`status='pending' AND due_at < now()`); it gives an auditable history of what was missed even if the goal changes later; and it allows per-window actions (`skip`, `snooze`, backfill).

### 1.8 `Event`

| Field | Type | Notes |
|---|---|---|
| `id` | uuid | |
| `user_id`, `habit_id` | uuid | |
| `window_id` | uuid? | Assigned by the engine; null when no window applies (bonus) |
| `tag_id`, `device_id` | string? | Traceability and debugging |
| `value` | number | Defaults to `habit.step_value` |
| `occurred_at` | timestamptz | **Client** time — supports offline taps replayed days later and manual backfill |
| `received_at` | timestamptz | Server time |
| `source` | `nfc \| widget \| manual \| notification \| shortcut \| api` | |
| `client_event_id` | string | **Idempotency key**, generated client-side |
| `status` | `applied \| duplicate \| rejected` | |

### 1.9 `Tag` and `TagBinding`

```
Tag:         id (opaque nanoid, ~12 chars) | label | physical_notes | created_at
TagBinding:  tag_id | user_id | habit_id | value_override? | active
```

Splitting them enables three usage modes from one sticker:

- **Personal:** one binding. Tap → logs to my account.
- **Shared:** several bindings with different `user_id`. One sticker in a shared space logs to whoever tapped it, resolved via `device_id → user_id`.
- **Reassignable:** change the binding's `habit_id` and the physical sticker now means something else. No rewrite.

A tap from a `tag_id` with no binding for that user returns `unbound`, and the app opens an "assign this tag to a habit" screen. That is the onboarding flow.

---

## 2. Window engine (`packages/core`)

Pure functions. No I/O, no `Date.now()` — `now` is always a parameter, which makes the engine testable without mocks and immune to flaky time-dependent tests.

### 2.1 Generation — `count / distributed`

For `target 2500`, `step 500`, `07:00 → 20:00`:

```
n     = ceil(2500 / 500) = 5 windows
span  = 13 h → 2.6 h per window
window i:  opens_at = start + i·(span/n)
           due_at   = start + (i+1)·(span/n)
```

| # | Opens | Due |
|---|---|---|
| 0 | 07:00 | 09:36 |
| 1 | 09:36 | 12:12 |
| 2 | 12:12 | 14:48 |
| 3 | 14:48 | 17:24 |
| 4 | 17:24 | 20:00 |

### 2.2 Applying an event — with cascade

This rule is what stops the system from nagging unfairly:

1. Find the earliest `pending` window for the habit on `local_date`.
2. Add `value` to `filled_value`.
3. If `filled_value >= expected_value` → `satisfied`, and **the surplus cascades into the next pending window**.
4. If no pending windows remain, the event is recorded as `bonus` — it counts toward the daily total and breaks nothing.

Effect: logging two servings back to back at 08:00 satisfies windows 0 and 1, and **no reminder fires at 12:12**. Without the cascade, getting ahead would be counted as falling behind — exactly the failure mode that makes people abandon these tools.

**Going past the goal is not an error.** Three litres against a two-litre target
is three litres, and it is done. The surplus never invents a window, never
satisfies one, and never touches a streak — but it *is* counted, because the
alternative is storing an entry and leaving it out of the total, which nothing on
any screen can surface. That splits the two numbers by source: `behind_by` is
measured from the windows, which cap at the plan; `done` is measured from the
entries, which are what happened. A `limit` needs no inverse rule — a ceiling
already accumulates past its maximum and reports `over_limit`, which is the whole
point of it.

### 2.3 Derived state — `behind_by`

```
behind_by = Σ (expected_value - filled_value)  over windows where due_at < now and status != satisfied
```

This produces the contextual message — *"One serving behind. 1.5 L left, 4 h to go."* — which is the reason this project exists.

### 2.4 Quota pacing — days left versus sessions left

A `quota` cannot use `behind_by`. Its window is only due at the end of the period, so you would first learn you were behind on Sunday night, when it is too late to act. A linear pace ("you should be at 1.7 sessions by Wednesday") is technically available but reads as nonsense.

The honest signal is **slack**:

```
sessions_remaining = target_count − done
days_remaining     = days left in the period, including today
slack              = days_remaining − sessions_remaining
```

| Slack | Meaning | Nudge cadence |
|---|---|---|
| ≥ 2 | Plenty of room | every 3 days |
| 1 | One spare day left | every 2 days |
| 0 | Must go every remaining day | daily, high urgency |
| < 0 | The period can no longer be reached | **silent** |
| complete | Target met | silent |

The last two rows matter as much as the first three. Nagging about a target that has become arithmetically impossible is the fastest way to teach someone to ignore notifications; the honest move is to say so once and stop.

Nudges are anchored to a wall-clock `preferred_time` rather than firing whenever the scheduler ticks, so they land when acting on them is realistic.

### 2.5 Restricted days for a quota

`days_of_week` on a quota does **not** remove the period's window — that would erase the whole week's target on an excluded day. It constrains which days are *opportunities*, which is what pacing must be measured against. A weekend-only commitment has two chances left on a Wednesday, not five, and reporting comfortable slack until Saturday would defeat the point.

Two consequences follow: nudges never fire on a day the habit cannot happen (there is nothing the user could do about it), and the critical message drops the "go today" wording on such a day.

### 2.6 Editing a goal

Goals are meant to move — five minutes of reading becomes ten, three gym sessions become four. A goal is not just a number, though: it has already produced windows, some filled, some referenced by reminders already sent, and a streak genuinely earned under the old target.

The rule is that **only the current day or period is rebuilt.** Yesterday happened under yesterday's goal and stays that way, so an edit can never retroactively destroy — or invent — a streak.

Within the current day:

- windows are regenerated against the new goal, and whatever was already logged is re-spread through the same cascade a real tap uses, so the day reads exactly as if the new goal had been in place all along;
- surplus windows are marked `skipped`, never deleted, because reminders reference those rows and a skipped window never counts against a streak — shrinking a goal cannot punish someone for windows that no longer exist.

**Changing a habit's type is refused.** Turning "hydration, five times a day" into "gym, three times a week" would move its windows to a different date key and orphan everything recorded. That is a new habit, not an edit.

### 2.7 End of day

A job at `day_start` marks every `pending` window whose `due_at` has passed as `missed`, then recomputes streaks. A day counts as complete when `filled_total >= target_value` (for `count`) or when all windows are `satisfied`/`skipped` (for the rest).

`skipped` windows **do not break a streak**. They are the escape hatch for "does not apply today" (travel, illness), and without that escape hatch people quit at the first broken streak.

**A streak is counted in the habit's own unit.** For every kind except `quota` that unit is the day. A `quota` files one window per period (§2.4), so counting it in days would find nothing on six days out of seven and cap a weekly gym target at a streak of one no matter how perfect the run — it is counted in periods instead. Three weeks of three sessions is a streak of three.

Two rules follow from that, and both are consequences of §2.5 rather than new policy:

- **`days_of_week` does not exclude periods.** It constrains which days within a period are opportunities. A period is not a weekday, so there is nothing to exclude.
- **The unit still in progress is never a break.** Two sessions into a three-session week is not yet a failure, exactly as 08:00 with nothing logged is not yet a failure. The streak behind it stands until the period actually closes.

The unit in progress is also what "your previous best" is measured against: the best run is the longest one ending at or before the unit that ended the current run, so a personal best can never be inflated by counting part of the run still going.

---

## 3. Reminder engine

### 3.1 Per-habit configuration

```jsonc
{
  "offsets_minutes": [-15, 20],    // relative to due_at: one before, one after
  "max_per_window": 2,
  "max_per_day": 6,
  "respect_quiet_hours": true,
  "escalate": true,
  "auto_mute_after_ignored": 3      // 3 ignored in a row → drop to 1 per window
}
```

### 3.2 Delivery — two channels

| Channel | Role | Rationale |
|---|---|---|
| **Server push** (Expo Push → FCM/APNs) | Primary | OEM battery killers destroy local schedulers regardless of whitelisting, and only the server knows `behind_by`. |
| **Local notification** (exact `AlarmManager` on Android, `expo-notifications` on iOS) | Backup + instant cancellation | Works with no network, and a tap cancels it in the same millisecond with no round-trip. |

Coordination: the backend sends push with a per-window `collapse_key`; the client cancels its local notification on receipt and vice versa. If both arrive, the collapse key removes the duplicate. On the wire that key is Expo's `collapseId`.

**Implemented** in `notifications/expo.ts`, selected by `PUSH_TRANSPORT=expo`. Three parts of it are load-bearing rather than incidental:

- **Dead tokens are cleared.** A ticket answering `DeviceNotRegistered` means the app was uninstalled or the token revoked. Left in place, the row is pushed to forever and every reminder reports itself delivered while nobody receives anything.
- **Reminders carry a TTL**, one hour by default. A hydration nudge that surfaces three hours late is noise, and noise is what gets this class of app uninstalled. Better that the push service drops it.
- **Failure never throws into the scheduler.** A tick that raised would abandon every habit evaluated after it.

**Not implemented: push receipts.** Expo only reports some delivery failures asynchronously, via `getReceipts` roughly 15 minutes after sending. Collecting them needs a ticket id stored per reminder and a second scheduled job. Without it, a token revoked in the way that only surfaces in a receipt is never cleaned up. Acceptable at one or two devices; not at scale.

**On iOS** the app must reschedule on every launch because of the hard **64 pending local notifications** limit. Android has no such cap but has the reliability problem instead — hence push being primary on both.

### 3.3 Actionable notifications

A reminder is useless if acting on it takes five taps. Every reminder ships with **action buttons that log without opening the app**:

```jsonc
// push payload
{
  "title": "Hydration",
  "body": "One serving behind — 1.5 L left, 4 h to go",
  "data": {
    "habit_key": "hydration",
    "window_id": "uuid",
    "suggested_value": 500,
    "unit": "ml",
    "deep_link": "nfctags://log?habit=hydration&window=uuid&value=500"
  },
  "categoryId": "HABIT_REMINDER",
  "collapseKey": "window:uuid"
}
```

| Action | Behaviour |
|---|---|
| **Log 500 ml** | Android: `PendingIntent` → `BroadcastReceiver` → enqueue event locally → dismiss notification → sync via `WorkManager`. **The app never opens.** iOS: `UNNotificationAction` handled in the background. |
| **Snooze** | Reschedules this window's reminder by a configurable interval |
| **Skip** | Marks the window `skipped` — does not break the streak |
| **Tapping the body** | Opens the deep link → log sheet, prefilled with the habit and suggested amount |

The payload carries everything needed to act, so the buttons work with no connectivity: the entry is queued locally and reconciled later via `client_event_id`.

### 3.4 Anti-noise

`auto_mute_after_ignored` is the safeguard missing from documented DIY attempts (the author of a well-known NFC water tracker **removed reminders entirely** because they became counterproductive). If three consecutive reminders for a habit produce no event within 30 minutes, the habit drops to a single reminder per window and is flagged in-app: *"Is this schedule still right?"*

### 3.5 The weekly summary — the signal reminders cannot carry

Every reminder is about one moment: this window is due, you are a serving behind. None of them can see the failure that actually ends a habit, which is drifting away from it. No single day is bad enough to fire anything, and then it has been three weeks.

So one week is compared against the week before it, per habit. **The comparison is the point.** "5 of 7 days" is a number; "5 of 7 days, down from 7" is a signal, and it is the only one in the system that can say the thing nobody notices in time.

The verdict is one of five: `new`, `improved`, `held`, `slipped`, `dormant`. A rate has to move by more than 10 points to count as a direction rather than noise — one day in seven is 14 points, so a real day of drift registers and a wobble does not.

Attention is **graded rather than boolean**, because flattening it would bury the case that matters:

| Level | When | Why |
|---|---|---|
| `urgent` | `dormant` — nothing logged this week, something last week | The habit was abandoned and no other signal exists |
| `watch` | `slipped`, or a rate under 50% | A real decline, or a habit that is chronically weak — usually a goal set wrong rather than a person failing |
| `none` | everything else | Silence is a feature here too |

Three rules stop it from crying wolf:

- **A first week is never scolded.** There is nothing to compare against, so a weak start is just a start.
- **Silence is not the same as failing.** A habit logged every day and never completed reads as zero days kept, exactly like one that was abandoned. Only the second has stopped, and only the second is `dormant` — which is why events are counted separately from windows.
- **A perfect week is never dormant.** A ceiling habit succeeds by producing no events at all: no coffee logged because none was drunk. Its windows close satisfied, and the rate says so.

A quota is counted in **sessions, not periods**. Its week holds exactly one window, so "0 of 1" would be true and useless where "2 of 3 sessions" is what happened and what can be acted on.

Delivery is deliberately not wired up yet: `notifications/delivery.ts` still logs to a console, and a digest nobody receives is not a signal. `GET /v1/summary` exists now; pushing it lands with real push.

---

## 4. Input methods

NFC is the fastest path, not the only one. All of these produce the same `Event` and pass through the same engine; they differ only in `source`.

| Method | Where | Notes |
|---|---|---|
| **NFC tap** | Tag within reach | The zero-friction path |
| **Notification action** | Anywhere | Logs without opening the app (§3.3) |
| **Today screen** | In app | Per habit: `+1 step` button, a stepper for a custom amount, and a time picker for backfill |
| **Home screen widget** | Anywhere | Same one-tap logging when no tag is nearby |
| **Catch-up entry** | In app | "I did 3 while I was out" — one event with `value = 3 × step`; the cascade rule (§2.2) distributes it across windows automatically |
| **Shortcuts / automation** | iOS | `POST /v1/events` with `habit_key` |

### 4.1 Backfill rules

Manual entry is not just "log now" — it must handle *"this actually happened at 3pm."*

1. `occurred_at` in the past → assign to the window where `opens_at <= occurred_at < due_at`. If it precedes the first window or follows the last, snap to the nearest one.
2. If that window is `missed`, it may transition **`missed → satisfied`** as long as `occurred_at` is within `habit.backfill_hours` (default 36 h).
3. Streaks are recomputed for every affected `local_date`.
4. `occurred_at` in the future is rejected, with a few minutes of tolerance for clock skew.

### 4.2 Deduplication applies to taps, not to intent

`dedupe_seconds` exists to absorb NFC bounce and uncertain re-taps. It must **not** apply to `manual`, `widget` or `notification` events: deliberately logging two servings in a row is legitimate and the system must not silently swallow the second one.

Idempotency via `client_event_id` still applies to *every* source — that protects against network retries and double-pressed buttons, which is a different problem from NFC bounce.

### 4.3 Undo — the escape hatch the instant tap requires

Deduplication cannot help with the case that actually happens: a phone brushing a
sticker in a pocket. That is one event, indistinguishable from a deliberate one,
and `skip` marks a window rather than removing a value. So a phantom serving both
inflates the total and — through the cascade of §2.2 — can satisfy windows and
suppress the reminders that were the entire point.

Three rules:

1. **It is a reversal, not a deletion.** The row survives and gains `voided_at`.
   Deleting it would make this the only operation in the system that destroys
   evidence: habits are archived, windows are skipped, history is immutable.
2. **The day is recomputed, not decremented.** Subtracting from the window a
   value landed in drifts — the cascade may have split one event across several
   windows, a later event may have filled the remainder, and a goal edit may have
   regenerated the set since. So the window set is reset and what survives is
   re-spread through the same cascade a real tap uses, exactly as §2.6 does for a
   goal edit. `skipped` windows are left alone: refilling one would resurrect a
   window that was deliberately retired.
3. **It is addressed by `client_event_id`, not by the server's row id.** An entry
   recorded with no connectivity has nothing else, so undoing it must not require
   first learning what the server called it — and that is also what allows an
   undo to be queued behind the entry it undoes.

Reaching it has to be as cheap as making the mistake: an action on the
confirmation itself, and the day's entries listed somewhere they can be removed
from. An undo available only in the three seconds a toast is on screen is half an
escape hatch — which is why `GET /v1/events` exists alongside it. `/v1/today`
returns an aggregate, and there is no individual tap inside an aggregate to take
back.

**On the device**, an undo splits into two cases that look alike and are not:

- **The entry is still in the queue.** The server has never seen it, so it is
  *dropped*. Sending it and then reversing it would record something that did not
  happen and then unrecord it, over a connection that may not exist for either
  half — and would leave a phantom serving on the server for as long as the second
  half stayed queued.
- **The server already accepted it.** The reversal is queued, exactly as the tap
  was, so an undo issued with no connectivity is not lost.

That split is also what removes the ordering hazard instead of managing it: a
reversal is only ever queued for an entry the server already holds, so it can
never overtake what it reverses. Its queue id is derived from its target, so
undoing twice collapses to one reversal rather than sending the same one again.

**Sequencing note.** This belongs to phase 2 rather than after it. What currently
stands between an accident and a record is the browser's confirmation prompt, and
that prompt is precisely what the instant tap removes.

---

## 5. API contracts

Base `/v1`. JSON. Auth: `Authorization: Bearer <device_token>`.

### 5.1 `POST /v1/events` — the critical endpoint

```jsonc
// request
{
  "client_event_id": "01J8X...",     // client-generated UUID — idempotency key
  "tag_id": "k3n9fj2mq7x1",          // or "habit_key": "hydration"
  "device_id": "uuid",
  "value": 500,                       // optional → habit.step_value
  "source": "nfc",
  "occurred_at": "2026-07-28T14:03:11-05:00"
}
```

```jsonc
// 200 — shaped to be displayed as-is in a toast, or read back by a shortcut
{
  "status": "applied",               // applied | duplicate | unbound | rejected
  "habit": { "key": "hydration", "name": "Hydration", "icon": "💧" },
  "progress": {
    "done": 1500, "target": 2500, "unit": "ml",
    "behind_by": 0,
    "next_due_at": "2026-07-28T17:24:00-05:00"
  },
  "message": "1.5 L of 2.5 L · on track 👌",
  "streak_days": 6
}
```

`message` is the **server's** responsibility, not the client's. That way an iOS shortcut can display it with no logic of its own, and every future client benefits.

### 5.2 Remaining endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/today` | Dashboard: habits with progress, current and next window |
| `GET` | `/v1/habits` · `POST` · `PATCH /:key` · `DELETE /:key` · `POST /:key/restore` | `POST` takes the same definition the profile seed uses, so the cross-field rules are enforced once. `DELETE` **archives**: the habit's events are days that happened, and restore is what keeps that from being a one-way door |
| `GET` | `/v1/tags` · `POST /v1/tags` | `POST` mints an opaque `tag_id` ready to write |
| `POST` | `/v1/tags/:id/bind` | Bind tag → habit. **Rebinding reassigns**, which is the point of §1.9 |
| `DELETE` | `/v1/tags/:id/bind` | Retires the binding; the tag stays named on past events |
| `POST` | `/v1/devices` | Adds a device, authenticated by one that exists. Token returned once |
| `PATCH` | `/v1/devices/me` | Where the push token lands — it arrives after permission, and changes on reinstall |
| `POST` | `/v1/windows/:id/skip` | "Not today" — does not break the streak |
| `POST` | `/v1/windows/:id/snooze` | Reschedule this window's reminder. **Not built:** needs a `snoozed_until` column and a check in the reminder engine |
| `GET` | `/v1/stats?habit=&from=&to=` | Heatmap, trends |
| `GET` | `/v1/summary?week=` | A week per habit against the week before. See §3.5 |
| `POST` | `/v1/events/batch` | Offline queue drain |
| `POST` | `/v1/events/:client_event_id/void` | Undo. Reverses the entry's effect on the day and keeps the row. See §4.3 |
| `GET` | `/v1/events?date=&habit=` | A day's entries, most recent first, each carrying the key an undo is addressed by. Voided ones are flagged, not hidden |
| `GET` | `/t/:tag_id` | **Web landing** (outside `/v1`). Renders; never logs. See §6.3 |
| `POST` | `/t/:tag_id/log` | What the landing page calls. Cookie auth, same response shape as `/v1/events` |
| `GET` | `/pair?token=` | Exchanges a device token for a session cookie, once, by hand |

### 5.3 Authentication

- **App:** long-lived device token issued at registration, revocable per device.
- **Automations (iOS Shortcuts):** long-lived token scoped to `events:write`, stored in the shortcut's header. **Never on the tag.** A cloned sticker yields a `tag_id` that is useless without a token.
- **Web landing:** session cookie. With no session it shows "whose tag is this?" rather than logging blindly.

  The cookie is `HttpOnly` (no script can read it), `SameSite=Lax` and `Secure` over TLS. `Lax` is exactly the right setting here and not a compromise: the cookie rides a top-level navigation from the tag, which is how the page loads at all, but a browser will not attach it to a cross-site `POST` — which is what makes the logging endpoint safe to accept. An `Origin` check backs it up for one header comparison.

  Pairing is the whole of onboarding in phase 1: `GET /pair?token=<device_token>`, opened by hand once on the phone that will be tapping. It redirects immediately so the token stops being the current URL the moment it is spent. The token is still the device token — same authority, same revocation — held by the browser instead of sent by an app.

---

## 6. Platform ingest

### 6.0 What is shared across platforms (`packages/client`)

Every client has the same three problems — talk to the API, survive having no
network, and never log the same tap twice — and none of them are platform
problems. They live in `packages/client`, which imports no platform API, reads
no ambient clock and reaches for no global `fetch`. That is what lets them be
tested exhaustively on a laptop, leaving each platform with only the part that
genuinely differs.

| Piece | Responsibility |
|---|---|
| `ApiClient` | Typed calls. `fetch` injected, so Node, browser and React Native all work |
| `EventQueue` | Store the tap, then send it. Backoff, retries, batch drain |
| `QueueStorage` | The port Room implements on Android; an in-memory one drives the tests |

Three rules the queue is built on, each earned from a specific failure:

1. **Store before send.** An Android `TapActivity` records and calls `finish()`,
   and may be killed microseconds later; anything held only in memory dies with
   it. This is also the difference from a Shortcuts automation, which fires an
   HTTP request with no connectivity and loses the entry silently forever
   (research §6.2).
2. **The idempotency key is generated once, at the tap.** Never regenerated on
   retry. This is what makes the ambiguous case safe — request arrived, server
   recorded it, reply lost on the way back — because retrying then yields
   `duplicate` rather than a second serving.
3. **Retry the transport, never the rejection.** A request the server answered
   with a 4xx will be just as wrong in an hour, so it stops and is kept for
   diagnosis. Anything unanswered — offline, timeout, 5xx — is the path being
   temporarily unavailable and is retried. `408` and `429` are the two 4xx codes
   that are about *now* rather than the request, so they retry too.

**`occurred_at` must come from the device's real wall clock.** The server
rejects future timestamps with a few minutes of tolerance for skew, so a phone
whose clock runs fast will have taps refused. The queue preserves the instant of
the tap rather than the instant of the send, which is what stops a day of
offline entries from all landing at the moment the phone reconnects.

### 6.1 Android — the instant tap (phase 2)

**Written to the tag:** a single NDEF URI record → `https://<host>/t/<tag_id>`.

```xml
<activity android:name=".TapActivity"
          android:launchMode="singleTask"
          android:theme="@style/Theme.Translucent.NoTitleBar"
          android:excludeFromRecents="true">
  <intent-filter>
    <action android:name="android.nfc.action.NDEF_DISCOVERED"/>
    <category android:name="android.intent.category.DEFAULT"/>
    <data android:scheme="https" android:host="<host>" android:pathPrefix="/t/"/>
  </intent-filter>
</activity>
```

`NDEF_DISCOVERED` outranks the browser in Android's tag dispatch, and since only this app declares that host and path, the OS launches it directly **with no chooser**. The activity draws nothing: it reads the `tag_id`, writes the event to a local queue (Room), shows a toast with `message`, cancels the pending local notification for that window, and calls `finish()`. Sync runs through `WorkManager`.

*Optional:* adding an **AAR** (Android Application Record) as a second NDEF record guarantees the app opens and sends users to the Play Store when it is not installed — at the cost of the web fallback. 504 bytes fits both records comfortably; decide after testing.

### 6.2 iOS — no tag rewriting (phase 3)

**The tags do not change.** Shortcuts matches automations on the chip's **UID** and ignores NDEF content entirely, so stickers written for Android work as-is.

- **Logging:** NFC personal automation → `Get Contents of URL` (`POST /v1/events` with `habit_key` and token) → "Run Immediately". No confirmation, and **no app install required** just to log.
- **iOS app:** adds the dashboard, notifications, offline queue and tag writing. It also exposes **App Intents**, so the shortcut can call the app instead of the URL and inherit the offline queue — the weakness of the pure-HTTP path.
- **Onboarding cost:** each tag requires the user to create an automation by hand. Not automatable. Mitigate with step-by-step in-app guidance and a shareable iCloud shortcut template.

### 6.3 Web landing `/t/:tag_id` — the wildcard

One URL serving three purposes:

1. **Phase 1 with no app:** tap the tag → browser popup → tap open → the page records the tap and shows progress. Two taps, but it validates the entire system before a line of Android code exists.
2. **Fallback:** the URL keeps working when the app is not installed.
3. **Onboarding:** someone without an account taps a tag and gets an explanation rather than a silent failure.

**The `GET` never logs.** This is the rule the whole page is built around. A `GET` that mutates would be triggered by things that are not a person tapping a sticker: Chrome prerenders from the address bar, chat apps fetch any URL pasted into them to build a preview, and a refresh or a back button re-issues it. Any one of those would record a glass of water nobody drank. So the `GET` renders, and the page issues `POST /t/:tag_id/log` on load. The user still sees one screen and does nothing extra.

The `POST` carries a `client_event_id` generated in the browser, and its `source` is `nfc` — which is the truth, and also what arms the debounce: a reload inside the habit's `dedupe_seconds` is a bounced read of the same tap and collapses to `duplicate` (§4.2). A retry of a *failed* request reuses its key, so a reply lost on the way back cannot become a second serving.

The page is a single self-contained file: no framework, no build step, no external request. It loads over whatever connection a phone has in a bedroom, and a page that needs a CDN to confirm a glass of water is a page that fails at night. Nothing the engine returns is interpolated into the markup — the script renders it through `textContent`, so a habit named `<script>` is text.

---

## 7. Profile schema

`profiles/example.json` is committed; `profiles/<name>.json` is gitignored. It is the declarative seed for an account — the same format serves import/export and lets someone else start from a shared configuration without inheriting anyone's data.

```jsonc
{
  "$schema": "../packages/schemas/profile.schema.json",
  "timezone": "America/New_York",
  "day_start": "04:00",
  "quiet_hours": { "from": "22:30", "to": "06:30" },
  "habits": [
    {
      "key": "hydration",
      "name": "Hydration",
      "icon": "💧",
      "type": "count",
      "unit": "ml",
      "target_value": 2500,
      "step_value": 500,
      "schedule": { "kind": "distributed", "start": "07:00", "end": "20:00", "carry_over": true },
      "reminders": { "offsets_minutes": [15], "max_per_window": 1, "max_per_day": 4 },
      "dedupe_seconds": 90
    },
    {
      "key": "wind-down",
      "name": "Wind-down routine",
      "icon": "🌙",
      "type": "deadline",
      "schedule": { "kind": "deadline", "opens_at": "20:00", "due_at": "21:30" },
      "reminders": { "offsets_minutes": [-30, 15], "max_per_window": 2, "escalate": true }
    },
    {
      "key": "medication",
      "name": "Medication",
      "icon": "💊",
      "type": "fixed_times",
      "schedule": { "kind": "fixed_times", "times": ["08:00"], "grace_minutes": 60 },
      "reminders": { "offsets_minutes": [0, 20, 45], "max_per_window": 3 }
    }
  ],
  "tags": []   // populated when stickers are written; real tag ids are never committed
}
```

---

## 8. Repository layout

```
nfc-tags/
├─ packages/
│  ├─ core/            # PUBLIC · pure TypeScript, no I/O, no Date.now()
│  │   ├─ windows/     #   generation per schedule kind
│  │   ├─ apply/       #   event application, cascade, dedupe, backfill
│  │   ├─ streaks/
│  │   └─ reminders/   #   which reminders are due and which are suppressed
│  ├─ schemas/         # PUBLIC · zod + JSON Schema shared by API and app
│  └─ client/          # PUBLIC · offline queue + typed API wrapper. No platform APIs
├─ apps/
│  ├─ api/             # PUBLIC · Hono + Postgres (Drizzle) + scheduler
│  └─ mobile/          # PUBLIC · Expo dev client
├─ profiles/
│  ├─ example.json     # committed
│  └─ *.json           # gitignored
├─ docs/
├─ _private/           # gitignored · local context only
└─ .env                # gitignored
```

**Stack:** pnpm workspaces + Turborepo · TypeScript throughout · Hono + Drizzle + Postgres · Expo dev client with `react-native-nfc-manager` (requires native code — **does not run in Expo Go**) and `expo-notifications` · Expo Push Service (one integration wrapping FCM and APNs) · Fly.io or Railway for deploys · `pg-boss` on the same Postgres for scheduling.

`packages/core` imports nothing from `apps/`. That dependency direction is what keeps the domain testable and reusable, and what lets iOS arrive later without touching any logic.

---

## 9. Phases

| Phase | Deliverable | Done when |
|---|---|---|
| **1 · Core** | `packages/core` with a tested window engine + `apps/api` + the `/t/:id` landing. Tags written with NFC Tools. | Tapping a sticker and opening the popup records the event with correct progress. No first-party app yet. |
| **2 · Android** | Expo app: invisible `TapActivity`, offline queue (Room + WorkManager), push and local notifications with action buttons, tag writing, dashboard, manual entry and widget. | **Tapping the phone requires no further interaction**, and the reminder fires only when actually behind. |
| **3 · iOS** | iOS app with App Intents plus an automation setup guide. Same stickers, no rewriting. | An iPhone logs into the same account without touching the hardware. |
| **4 · Multi-person** | Accounts, shared bindings, challenges. | Two phones, one sticker, two counters. |

Phase 1 starts with three habits covering three distinct types (`count`, `deadline`, `fixed_times`), exercising the whole engine without inflating scope.

---

## 10. Open decisions

| # | Decision | Recommendation |
|---|---|---|
| 1 | Write an AAR alongside the URI record? | Decide after testing dispatch on a real device. Skip it if the web fallback behaves well. |
| 2 | API host | A short one helps — the URL is visible in the browser popup during phase 1. |
| 3 | Write to Health Connect / Apple Health? | Yes, phase 2+. Ecosystem integration, not a dependency. Low cost, high value. |
| 4 | Home screen widget | Phase 2. The backup for when no tag is nearby. |

---

## 11. Explicitly out of scope

- A general-purpose NFC reader/writer (NFC Tools does it better).
- A PWA as the primary product — iOS Web Push only works when installed to the Home Screen, with no Background Sync.
- NTAG 424 DNA / anti-cloning. The worst possible attack is someone logging a glass of water.
- Heavy gamification (XP, badges, levels). TagTrack already competes there; the differentiator is the window engine.

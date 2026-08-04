# Where the engine runs

**Date:** 2026-08-03
**Status:** **accepted** 2026-08-03. The phone is the engine; the server becomes
a replica. [moving-the-engine.md](./moving-the-engine.md) is the plan.

What settled it was not the argument below but a bug. With the laptop asleep for
eighteen hours the app showed Sunday's numbers as though they were Monday's,
because every number on the dashboard is computed by `getToday()` and the phone
has no way to derive a day for itself. Taps kept working — they go through the
local queue — so the app said "recorded" while the totals did not move. The
failure predicted in §5 arrived on its own before the decision was taken.
**Background:** [architecture.md](./architecture.md) says what runs where *today*.
This file asks whether that is still the right answer, and shows what was
measured on real hardware before answering.

---

## 1. The question

[architecture.md](./architecture.md) §6 puts `packages/core` on the server and
nowhere else: the server owns state, the phone is "a fast client with a memory".
Every reminder, every "you are one serving behind", every sentence a client
displays, is computed there.

The alternative is to invert it. **The phone owns the truth, and the server
becomes a replica** — a backup, a big screen, and somewhere to put a web page for
manual entry.

This is worth asking now and not later for one reason: **nothing is deployed.**
No historical data, five of eight stickers unwritten, no domain, no host. The
cost of changing models is days. In six months, with data and stickers on
furniture, it is weeks.

### 1.1 What is *not* being decided

- **Whether the server exists.** It does either way. The question is whether it
  is *authoritative*.
- **Whether `packages/core` changes.** It does not. See §3.1.
- **The wording, the cascade, the window model, silence.** All of
  [design.md](./design.md) is untouched by this. This is a deployment question.

---

## 2. Why the question came up

Two observations, in the order they arrived.

**The health integration cannot be reached from a server.** Health Connect is an
on-device datastore reached over binder. There is no server API — not private,
not paid, not enterprise. Google Fit's REST API was the only server-side route
that ever existed and is being turned down in late 2026. HealthKit never had one.
So a server-authoritative design writes hydration by pushing to the phone and
having the app do it: a round trip over the internet to reach something 5 cm
away, and only as reliable as the push.

**Most of the known gaps share one cause.** Of the thirteen entries in
[status.md](./status.md) §3, seven exist *only* because the server is
authoritative and its address is written on the chip:

| Gap | Why it exists |
|---|---|
| No push receipts | Only a server that pushes needs receipts |
| Landing has one account per browser | Only the browser tap path needs the landing |
| A tap can take 15 minutes to reach the server | Only matters if the server is where truth lives |
| The notification never gains the server's sentence | The sentence is computed remotely |
| Tag origin and cleartext exception are the same value | The chip carries a resolvable host |
| One intent filter, one origin | Same |
| Two taps for a URL on the chip | The chip carries an `http` URL every browser claims |

When more than half the known problems share a root cause, the root cause is the
decision rather than the problems.

---

## 3. What was measured

Three spikes, on a Pixel 9a running Android 17 (API 37), 2026-08-02. The code is
in `apps/mobile/src/spikes/` and `apps/mobile/android-src/*Spike*.kt`.

### 3.1 The engine runs on the phone unchanged

`packages/core` has **zero runtime dependencies** and twelve source files. `now`
is always a parameter. That purity was imposed for testing; it turns out to be
what makes the engine portable.

| Question | Result |
|---|---|
| Does Metro resolve it? | Yes. No resolver configuration. 681 modules, 1.8 MB bytecode |
| Does Hermes's `Intl` do what `time.ts` needs? | **13 of 13 checks pass** |
| What does a full pass cost? | 69 ms cold — windows, cascade, progress, sentence |

The second row is the one that could have ended the discussion. `core/time.ts`
rests entirely on `Intl.DateTimeFormat` with an arbitrary `timeZone`,
`hourCycle: 'h23'` and `formatToParts`. Node has full ICU; Hermes on Android
delegates to the platform's, and the two are not the same build. The checks cover
the zone database, every `formatToParts` part, `h23` at midnight, DST in both
directions for a zone that has it, the logical day under a 04:00 `day_start`, and
the produced sentence — `1 L of 2.5 L · on track`, byte-identical to the
server's.

Every expected value is pinned from Node's ICU and asserted in
`engineOnDevice.test.ts`, so a failure on the device is unambiguously Hermes
rather than a wrong expectation.

**Consequence:** running the engine on the phone is a deployment change, not a
rewrite. That is the single most important input to this decision.

### 3.2 Local reminders work, and cost one permission

All measured with the app's process **dead**.

| Mode | Without `SCHEDULE_EXACT_ALARM` | With it |
|---|---|---|
| `setExactAndAllowWhileIdle` | falls back to inexact, **68.5 s late** | **98 ms** |
| `setAlarmClock` | **throws** | **216 ms** |
| `setAndAllowWhileIdle` | 68.5 s late | — |

Four findings worth keeping:

1. **An alarm is a timer, not an alarm clock.** It lives in the system's
   `AlarmManagerService`, not in the app, which is why it survives the process
   being reaped. What it fires is our choice: an ordinary, silent notification.
   Intrusiveness is the notification channel's business and needs no permission.
2. **`setAlarmClock` also requires the permission.** It is not a privileged
   escape hatch, and it would be the wrong choice anyway — it puts an alarm icon
   in the status bar, which is a lie for "drink water".
3. **The permission arrives denied** even when declared, from Android 14 on.
4. **Force-stop cancels alarms and cannot be made not to.** Measured: the pending
   queue empties. This is Android honouring the user, not a defect — and it is
   the usual reason people conclude local reminders are unreliable.

A reboot clears alarms; a `BOOT_COMPLETED` receiver re-registers them. Verified
end to end: the receiver fired, read three persisted alarms and re-registered all
three.

**Not measured: deep Doze.** The device would not leave `QUICK_DOZE_DELAY` with
adb attached over Wi-Fi — the connection itself prevents it. The 98 ms above is
screen-off, unplugged and discharging, but not deep idle.

### 3.3 Health Connect works, and deduplicates on our own key

| Step | Result |
|---|---|
| Availability | `SDK_AVAILABLE` |
| Write 250 ml | **84.7 ms** cold, **4.8 ms** warm |
| Replay the same `clientRecordId` | total unchanged — **deduplicated** |
| Write a different `clientRecordId` | total 250 → 500 ml, so the read is live |
| Read back today | correct, origin attributed to this app |

`Metadata.manualEntry(clientRecordId)` is the detail that matters:
**Health Connect deduplicates on that id.** Passing the tap's own
`client_event_id` makes the write idempotent with the same key that already makes
the queue and the spool handoff safe. `deleteRecords` accepts the same key, so an
undo maps one to one.

Cost: Health Connect declares `minSdk 26`, so adopting it makes Android 8.0 the
floor. It costs nothing in practice — Health Connect does not exist below 26.

### 3.4 The consequence nobody asked for

Health Connect is not only an output. `SleepSessionRecord`,
`ExerciseSessionRecord` and `StepsRecord` are readable, which means **a window
can close without a tap** — the wind-down habit satisfied because the phone knows
when sleep started, the gym quota satisfied from the watch.

Reading is as impossible from a server as writing. So this class of feature is
not merely harder server-side; it is unreachable.

It is not free, and the tension should be named: [design.md](./design.md) says
windows are the plan and events are the record. A window satisfied by a sensor
has no event behind it, so one has to be synthesised under a new `EventSource`
— `health` — and a decision made about whether sensor data carries the same
authority as a deliberate tap, and what happens when the two disagree.

---

## 4. The two models

### 4.1 Server-authoritative (today)

The server holds state, runs `core`, evaluates reminders on a 60 s tick and
pushes through Expo. The phone captures taps into a spool, queues them, and
displays what comes back.

**Its real strength** is that one deploy fixes every client, and that a machine
outside the phone can be relied on to be awake.

**Its real weakness today** is that the machine outside the phone is a laptop on
DHCP. It is off at night and absent when its owner leaves the house. The
availability the model is built on is a promise that only a paid host keeps.

### 4.2 Phone-authoritative

The phone holds state and runs `core`. Reminders are pre-scheduled from the day's
windows as local notifications and cancelled instantly on a tap. Health Connect
is written directly. The server keeps its routes and becomes a replica: backup,
web reading, manual entry, weekly digest.

**One writer of truth, always.** The engine may run in both places; only one
result may win. Otherwise this reintroduces the two-opinions problem
[architecture.md](./architecture.md) §6 correctly warns about.

**What makes it cheap here** is that the domain is already event-sourced: events
are immutable and idempotent by `client_event_id`, a void is an event, history
never changes. Merging two logs is a union by that key, then replay. There is no
conflict to resolve because there are no in-place updates.

---

## 5. Head to head

| | Server-authoritative | Phone-authoritative |
|---|---|---|
| Truth available when the user is | when the host is up and reachable | always |
| Tap → correct state on screen | round trip; up to 15 min today | immediate, offline |
| Reminder cancelled by a tap | after the drain reaches the server | instantly, offline |
| Notification carries the real sentence | needs a push after the drain | already local |
| Health Connect write | push → wake app → write | direct, 5 ms |
| Window closed by sleep/exercise data | **impossible** | possible |
| What the chip must carry | a resolvable host | an opaque id, no host |
| Two-tap browser confirmation | present | gone |
| Engine bug fix | one deploy | an app release |
| Schema migration | one deploy | every install, old versions in the wild |
| Debugging state | `sqlite3` on the file | `adb`, or a diagnostics export to build |
| Second device / real-time | natural | needs sync design |
| Monthly cost | VPS + domain + TLS + uptime | none |
| iOS later | push is more capable there | dynamic re-evaluation is restricted |

---

## 6. The strongest case against the recommendation below

Stated separately so it is not buried.

1. **If this ever becomes a product, the table above inverts.** Migrations on
   device, engine fixes needing releases, and OEM battery managers (Xiaomi,
   Huawei, Samsung, Oppo) killing alarms are all tolerable for one person on a
   Pixel and all painful at scale. A Pixel 9a is the best case, and every
   measurement here comes from one.
2. **Bidirectional sync is where effort is underestimated.** The common estimate
   is ~3× the cost of purely local storage, and harder to debug. The event log
   makes it cheaper, not free.
3. **Losing the phone loses everything up to the last backup.** Backup stops
   being good practice and becomes a launch requirement.
4. **iOS is genuinely worse.** Pre-scheduled local notifications fit — the day's
   windows are known in advance — but the dynamic parts (auto-muting after
   repeated ignores, going quiet when a period is out of reach) can only be
   recomputed when the app is opened or a tap arrives.
5. **One unmeasured number**: deep Doze (§3.2).

---

## 7. Recommendation

**Invert it. The phone is authoritative; the server is a replica.**

The reasoning in one line: the work already done — a pure engine, an event log,
idempotency by `client_event_id`, immutable history — is exactly the
precondition for a local-first model, and merely good hygiene for a
server-authoritative one. The architecture was built for this without meaning to
be.

Supporting it: seven known gaps disappear (§2), the health integration becomes
reachable at all (§3.3), a class of feature becomes possible that no server can
offer (§3.4), and the running cost goes to zero — which matters, because the most
likely way this project dies is not a bug but a laptop that never becomes a real
server.

Against it: everything in §6, of which only item 1 would change the answer, and
only if this stops being a personal project.

### 7.1 What survives

| Piece | Fate |
|---|---|
| `packages/core` | **unchanged**, now runs on the phone |
| `packages/schemas` | **unchanged**, still the contract between phone and replica |
| `packages/client` | kept; `EventQueue` replicates upward instead of sending to truth |
| `apps/api` | routes kept as replica and web reading; the scheduler is demoted to the weekly digest |
| The chip | carries an opaque id and no host — AAR or a custom scheme |
| Reminders | local, pre-scheduled from the day's windows, cancelled on a tap |

### 7.2 Reminders should not ask for the permission

Default to inexact alarms. A minute of drift is invisible for hydration,
wind-down, reading, tidying and a weekly gym target, and asking for nothing costs
no onboarding screen. Offer `SCHEDULE_EXACT_ALARM` in context, later, only if a
`fixed_times` medication habit is added — which is the one case where the minute
plausibly matters.

---

## 8. What would reverse this

Written down so the decision can be revisited on evidence rather than mood.

- This stops being a single-user project.
- Deep Doze turns out to defer alarms past the point where a reminder is useful.
- A second device becomes a real requirement rather than a hypothetical.
- On-device state proves too hard to inspect when something goes wrong.

---

## 9. Open questions

1. **Backup shape.** Push the event log to the replica on a schedule, or stream
   it? What is the recovery story on a lost phone, and is it testable?
2. **Manual entry from the web.** The replica accepting events makes it a second
   writer. Simplest resolution: the web queues *proposed* events the phone
   absorbs and replays, so the phone stays the only thing that decides.
3. **Does sensor-derived satisfaction outrank a tap?** §3.4.
4. **Replay cost.** A year of events must not be replayed at every launch;
   materialised state plus incremental application, with the log as the source of
   truth for a rebuild.
5. **Deletions made inside Health Connect** are invisible to us without the
   Changes API (`getChangesToken` / `getChanges`). Worth deferring.

# Runtime architecture

**Date:** 2026-07-29
**Background:** [research.md](./research.md) says what the platforms permit.
[design.md](./design.md) says what a habit means. This file says **what runs
where, and who notifies whom** — the view neither of the other two provides.

---

## 1. The places code runs

There are five, and two of them live inside the same phone without knowing about
each other.

### 1.1 The tag

Runs nothing. It is dead memory: a few hundred bytes holding
`https://<host>/t/<tag_id>` and nothing else. No battery, no clock, no idea
which habit it stands for. Its whole value is that the id is opaque and only the
server knows what it means (design §1.2).

### 1.2 The Android system

Not the app — the OS. It does three things for us, and all three are free:

| Service | What it gives us |
|---|---|
| Tag dispatch | Reads the chip and decides which app receives the intent |
| `WorkManager` | Persists queued jobs in its own database and runs them when conditions are met |
| Notification tray + FCM client | Receives pushes and shows notifications while the app is dead |

### 1.3 The app — two tenants, not one

This is the distinction that matters most, and the one the rest of the document
keeps returning to.

| Tenant | Language | Lifetime | Contains |
|---|---|---|---|
| Native layer | Kotlin | milliseconds | `TapActivity`, the notification-action `BroadcastReceiver`, the `Worker`. Possibly its own process — §8.2 |
| JS runtime | TypeScript | seconds to minutes | The UI, and **`packages/client`** |

They share a phone and a directory on disk. They share no memory, they do not
call each other, and they are almost never alive at the same time. **That is the
seam** (§8).

### 1.4 The browser

Phase 1 only. Loads `/t/:tag_id`, which renders and never logs; the page then
issues the `POST` itself (design §6.3).

### 1.5 The server — `apps/api`

One Node process doing three jobs at once:

- serves HTTP with Hono,
- owns state in SQLite (Drizzle),
- and wakes itself on a `setInterval` to evaluate reminders
  ([index.ts](../apps/api/src/index.ts), every `SCHEDULER_INTERVAL_SECONDS`,
  default 60).

There is no separate scheduler service. And **`packages/core` runs here and
nowhere else** — the window engine, the cascade, `behind_by`, the wording of
every message.

### 1.6 Expo Push Service and FCM

Third-party cloud. Not ours, not programmed by us, and not failing in ways we
control.

### 1.7 What is *not* a place

**`packages/schemas` runs nowhere.** It is the shape of the data, compiled into
both the server and the phone so the two agree. A contract, not a component.

---

## 2. The map

```
   THE ROOM                     THE PHONE                          THE NETWORK
   ────────                     ─────────                          ───────────

   ┌─────────┐
   │  tag    │  NFC field
   │ <tag_id>│─ ─ ─ ─ ─ ─ ─▶ ┌──────────────────┐
   └─────────┘               │  Android system  │
    (dead memory)            │  · tag dispatch  │
                             │  · WorkManager   │
                             │  · notifications │
                             └────┬────────┬────┘
                                  │        │
                        launches  │        │  runs
                                  ▼        │
                        ┌──────────────┐   │
                        │ TapActivity  │   │
                        │   (Kotlin)   │   │
                        │   ~ms alive  │   │
                        └──────┬───────┘   │
                               │ writes    │
                               ▼           │
                        ╔═════════════╗    │
                        ║    SPOOL    ║    │  ◀── the seam: one file per tap
                        ║  one file   ║    │      (§8)
                        ║   per tap   ║    │
                        ╚══════╤══════╝    │
                               │ reads     │
                               ▼           ▼
                        ┌──────────────────────┐
                        │  JS runtime          │        ┌──────────────────┐
                        │  packages/client     │───────▶│    apps/api      │
                        │  · SQLite queue      │  HTTP  │  Hono + SQLite   │
                        │  · EventQueue        │◀───────│  packages/core   │
                        │  · UI                │        │  scheduler (60s) │
                        └──────────────────────┘        └────────┬─────────┘
                                  ▲                              │
                                  │        notification          │ push
                                  └──────────────────────────────┤
                                                                 ▼
                                                        ┌──────────────────┐
                                                        │ Expo Push → FCM  │
                                                        └──────────────────┘
```

---

## 3. Flow: a tap (phase 2)

| # | Where | What happens | Network? |
|---|---|---|---|
| 1 | tag → OS | The chip emits the URL. Only this app declares that host and `/t/` prefix, so Android launches `TapActivity` with no chooser | no |
| 2 | Kotlin | Extract `tag_id`, generate `client_event_id`, write the spool file, cancel this window's local notification, show a toast, enqueue the drain, `finish()` | no |
| 3 | — | **The user has already walked away.** The tap is durable on disk and has touched no network | no |
| 4 | OS | `WorkManager` waits for connectivity and starts the `Worker` | no |
| 5 | Kotlin → JS | The `Worker` starts JS headlessly. JS ingests the spool into its SQLite queue and calls `EventQueue.drain()` | no |
| 6 | JS → server | `POST /v1/events/batch` | **yes** |
| 7 | server | Validate against `schemas`, run `core` (cascade, windows), write SQLite, compose `message` | — |
| 8 | server → JS | The reply lands. JS marks the entry `sent` and can surface the server's sentence | **yes** |

The network boundary sits between 5 and 6. Everything above it works on a plane.

## 4. Flow: a reminder

This one **starts at the server**, which is what makes it possible at all.

| # | Where | What happens |
|---|---|---|
| 1 | server | The `setInterval` fires. Nobody asked; the phone does not exist as far as it is concerned |
| 2 | server | Close expired windows, then ask `core` whether anything is worth interrupting for |
| 3 | server → Expo | HTTP to Expo Push Service with the payload and a per-window `collapseId` |
| 4 | Expo → FCM | Expo translates to FCM (and to APNs once iOS exists) |
| 5 | FCM → OS | Google delivers to the **Android system**, not to the app |
| 6 | OS | The notification appears. **The app may be closed, or never opened since boot** |
| 7 | Kotlin | If an action button is pressed: `BroadcastReceiver` → same spool → resume at step 4 of §3 |

Step 6 is the reason the server exists. Nothing running inside the app can
promise a notification three days after the app was last opened and the OEM
battery manager killed it (research §3).

## 5. Flow: the web landing (phase 1)

| # | Where | What happens |
|---|---|---|
| 1 | OS | No app declares that host, so the browser prompt appears |
| 2 | user | Taps "open". **This is the extra tap phase 2 removes** |
| 3 | browser → server | `GET /t/:tag_id`. The server **renders and logs nothing** |
| 4 | browser | The loaded page issues `POST /t/:tag_id/log` with the cookie |
| 5 | server | Same `core`, same database, same sentence the app will show |

What this flow has no version of: a queue. With no connectivity the entry is
lost. That is precisely what the app buys.

---

## 6. Why each part depends on the other

**Why a server rather than everything on the phone.** Two things the phone
cannot do alone. First the message: *"one serving behind, 1.5 L left, 4 h to
go"* needs the whole day's state and the window engine. Second, and more
important, the push: only something awake outside the phone can cause a
notification to fire while the app is dead.

**Why the spool rather than sending from `TapActivity`.** Because the activity
dies in milliseconds, deliberately. If the HTTP request lived there, a tap with
no connectivity would be a lost tap — exactly the failure of automation-only
setups documented in research §6.2. Store first, send later, is the only way the
promise "a tap is never lost" is true.

**Why `WorkManager`.** Because after step 3 of §3 **nothing in the app is
alive**. The activity finished; JS never started. Something has to wake up later,
and the only party that can promise that across process death and reboots is the
OS.

**Why JS does the sending, not Kotlin.** The sending rules — when to retry, which
`4xx` codes are about *now* rather than the request, backoff, idempotency — are
already written and tested in [queue.ts](../packages/client/src/queue.ts).
Rewriting them in Kotlin means maintaining two versions that diverge silently.
It is also what makes iOS cheap later: the same piece is reused.

**Why Expo Push rather than FCM directly.** One integration instead of two. Expo
wraps FCM and APNs behind the same payload, so the day iOS arrives the server
does not change.

**Why `core` only on the server.** If the window engine also ran on the phone
there would be two opinions about whether you are behind, and they would need
reconciling. The server is the single source of truth; the phone is a fast client
with a memory.

---

## 7. Credentials

### 7.1 The cookie *is* the device token

There is no session table and nothing derived. `issueSession` stores the device
token verbatim in the cookie ([session.ts](../apps/api/src/session.ts)), and
cookie resolution and `Authorization` resolution run the **same query**: hash
what arrived, look it up in `devices.token_hash`.

| Client | How the credential travels |
|---|---|
| The app | `Authorization: Bearer <token>` |
| The browser | `Cookie: nfc_session=<the same token>` |

So the browser is not "a user authenticated by cookie" — it is **another
registered device**, revocable the same way.

**Why:** a tap from a sticker is a top-level navigation. The browser builds that
request, so no header can be attached to it, and the only credential a browser
carries by itself is a cookie. The alternative would be putting the token in the
URL written to the chip, which violates §1.1 — the tag carries no secrets,
because anyone can read and clone it (research §2).

### 7.2 What is lost when a browser is cleared

Three separate things, and only one of them is in the browser:

| Thing | Where it lives | Affected by clearing cookies? |
|---|---|---|
| The data (events, windows, streaks) | Server SQLite, under `user_id` | **No** |
| The account (the `users` row) | Server SQLite | **No** |
| The credential | Its hash in `devices`; the original only in the cookie | **The copy, yes** |

Clearing cookies loses **access, not data**. Re-opening
`/pair?token=<same token>` restores the session exactly as it was.

### 7.3 The sharp edge

The token is stored as a SHA-256 hash and the plaintext is shown once at
registration ([ids.ts](../apps/api/src/ids.ts)). So if the cookie is cleared
*and* the pairing link is gone, the server cannot reproduce it — not with
difficulty, but cryptographically. With the browser as the only paired client
there is no other authenticated device from which to mint a replacement via
`POST /v1/devices`, leaving direct database access or a fresh account as the only
ways back.

Two mitigations, in order of effort: **keep the pairing link somewhere durable**,
and install the app, whose own token makes the two clients independent.

Two further consequences of the cookie being the token:

- **A browser session cannot be revoked independently of the device**, because
  they are one row. Irrelevant for one person; the first thing to separate for
  several.
- Over plain HTTP the token crosses the network in the clear — the `Secure` flag
  is set only under TLS. Acceptable when the worst available attack is logging a
  glass of water nobody drank (design §11), and self-correcting on any real
  deployment.

### 7.4 Where a federated login would sit

Google Sign-In (or any OIDC provider) would be a layer **above** this, not a
replacement. `users` gains a stable subject id and an email; a new flow verifies
the provider's ID token, finds or creates the user, and **mints a device token**.
Every request after that authenticates exactly as it does now.

Its real value is not convenience but recovery: it removes the dead end in §7.3.
It is also a prerequisite for phase 4, so it is on the path rather than a detour.

---

## 8. The seam: handing a tap from Kotlin to JS

Three native writers can capture a tap: `TapActivity`, the notification-action
`BroadcastReceiver`, and — in principle — JS itself. That reads like a
concurrency problem, and it is not, because of one constraint: **the sender is
always JS** (§6). The native layer therefore never reads the queue, never updates
`attempts`, never touches `next_attempt_at`, and never prunes. It only captures.

So this is not two writers on one queue. It is **one capturer and one owner.**

**The spool.** Native writes one file per tap: serialise, write to a temporary
name, `rename()` into place. `rename()` is atomic, so a reader never sees a
partial entry. JS lists the directory, appends each entry to its SQLite queue,
and deletes the file.

**Why it is replay-safe.** The `client_event_id` is generated at the tap, in
Kotlin — rule 2 of design §6.0. If the process dies between "appended to the
queue" and "deleted the spool file", the entry is ingested twice and collapses,
because `append` is first-write-wins on that key. The idempotency key that makes
network retries safe makes this handoff safe for the same reason.

**Why files rather than a shared SQLite table.** Two candidates were considered
and rejected. Native inserting straight into the queue table duplicates the
schema across two languages, where a migration on the JS side breaks a hardcoded
Kotlin `INSERT` silently. A separate inbox table inside the same database avoids
that but puts a database open — and a possible `SQLITE_BUSY` during a concurrent
drain — on the critical path of the tap. A spool of files has no schema, no
locking, and needs no database open, which keeps the native layer at the size
that can be reasoned about without a device to test on.

**Durability caveat.** `rename()` is atomic but true durability against power
loss needs an `fsync` before it. The threat being designed for is process death
— the activity finishes and the process is reaped — where the page cache
survives. The `fsync` is cheap enough to do anyway.

### 8.1 What wakes the drain

Three triggers with different jobs:

| Trigger | Who enqueues it | Role |
|---|---|---|
| One-time job after each capture | The native code that just wrote the spool file, with a `CONNECTED` constraint | Prompt sync. The constraint gives retry-on-reconnect for free |
| Periodic job | Registered once | Backstop, at Android's 15-minute floor, for a dropped job or a long offline stretch |
| App foregrounded | JS directly, no `WorkManager` | Cheapest and most reliable; where the pending count is reconciled |

`drain()` is TypeScript and `WorkManager` is Kotlin, so the `Worker` body starts
the JS runtime headlessly. That native module is the second-thickest native piece
in the project, which is why the periodic job and the foreground drain come
first: they need no custom native code, and the cost of doing without the
one-time job is measurable rather than theoretical.

**That cost is worth stating plainly.** Until a tap reaches the server, the
server believes it never happened. The `TapActivity` cancels the *local*
notification instantly and offline, so that channel is covered — but push is the
primary channel (design §3.2) and its reminder offsets are on the order of tens
of minutes after `due_at`. A drain deferred by fifteen minutes can land inside
that window, and being nagged for something already done is the exact failure
this project exists to prevent.

### 8.2 Where the tap process starts, and what decides it

The seam above assumes the capture is cheap. That assumption rests on something
no amount of reading settles: a plain Kotlin activity does not start the
JavaScript runtime, but Expo's `Application` still runs on a cold start, and only
a phone can say what that costs. `apps/mobile` therefore exists as an instrument
before it exists as an app — see
[apps/mobile/README.md](../apps/mobile/README.md) for the protocol.

Two branches, one flag (`NFC_TAGS_TAP_PROCESS`) rather than two codebases:

| | Branch 1 — shared process | Branch 2 — `android:process=":tap"` |
|---|---|---|
| Where the tap runs | The app's default process | Its own, bare |
| Pays for Expo and React Native init | Yes | No: `onCreate` returns before it |
| Pays for the startup `ContentProvider`s | **Yes, irreducibly** | No |
| Cost | None. It is the plan of record | A manifest attribute and a process check |

**The `ContentProvider` line is the one that can move the decision.** Android
instantiates them between `attachBaseContext` and `Application.onCreate`, so a
guard inside `onCreate` runs too late to avoid them — and `expo-notifications`
and `WorkManager` both bring one. But providers declared without
`android:process` are only instantiated in the default process, so a second
process skips them entirely. If that gap measures large, branch 2 stops being a
contingency and becomes the plan.

**A third outcome has to be named before measuring**, or it will be misread as
Expo's fault: the system floor eating the budget on its own. Reading the chip and
dispatching the intent belongs to Android. If that alone exhausts the budget, the
honest conclusion is that an instant tap is not reachable on that phone, and what
gets revisited is the promise rather than the stack.

**Branch 2 makes the spool a cross-process channel**, which it already is by
construction. That is the decision in §8 ageing well rather than a new argument:
`rename()` stays atomic across processes, a directory in the app sandbox needs no
IPC, and the SQLite alternatives that were rejected for having lock contention on
the critical path would have had it for real rather than in theory.

It also puts one behaviour at risk that is worth checking on the same pass. A
text toast is drawn by a window the app's own process owns — the system queues
the request and calls back into the process to show it. A bare process that
finishes immediately and holds no component is the ideal candidate to be reaped
before that callback lands. It normally survives as a cached process, but if the
toast does not appear, the fallbacks are a notification (drawn by the system, so
it survives process death) or holding `finish()` back by a few milliseconds.

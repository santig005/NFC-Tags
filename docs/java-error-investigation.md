# The "Java error", and where the project stands

**Date:** 2026-08-04
**Written by:** a Fable pass over the codebase, at the user's request, after
three prior attempts (in the main working session) to catch this on-device
found no crash. This is a fourth pass, from evidence rather than from the
phone.

---

## 1. The symptom, restated precisely

The user reported: while trying to delete a record from a habit whose day was
already complete, and separately while using the app away from home (outside
Wi-Fi range of the server), an error appeared that read like a raw Java
exception rather than an app message.

Three prior investigations in this session found:

- The crash log buffer (`logcat -b crash`) was empty at every check.
- No `FATAL EXCEPTION` in the main buffer.
- `TapActivity` reported no spool-write failures around the relevant
  timestamps.

**Conclusion those three checks support: it was not a native crash.** The app
did not die. Something *displayed* a raw error string instead.

## 2. Where a raw exception message can reach the screen

A grep across `apps/mobile/src` for every place an exception's `.message` is
shown, rather than a written sentence:

```
dashboard.ts:334   function describe(cause) { return cause.message ... }
SyncPanel.tsx:49   error: cause instanceof Error ? cause.message : ...
trace.ts:67        failed: cause instanceof Error ? cause.message : ...
```

`describe()` in `dashboard.ts` is the one that matters. It backs `loadToday`,
`loadEntries`, `loadHistory` and `loadDay` — every read the new local engine
does — and whatever it returns is shown verbatim as `state.error` on
`TodayScreen`, `HabitScreen`, `HistoryScreen` and `DayScreen`.

So the question becomes: what can throw a message that *reads* like Java?

## 3. What was found searching public reports

Asked to, so this checked outside the repository. Expo's own issue tracker has
a long-standing, still-open class of report matching this shape exactly:

> `Call to function 'NativeDatabase.prepareAsync' has been rejected. Caused
> by: java.lang.NullPointerException: java.lang.NullPointerException`

— [expo/expo#28176](https://github.com/expo/expo/issues/28176),
[#28297](https://github.com/expo/expo/issues/28297),
[#34990](https://github.com/expo/expo/issues/34990). The pattern across all
three: `expo-sqlite`'s Android native module, under some state or concurrency
condition, rejects a JS promise with the raw Kotlin/Java exception's
`toString()` rather than a translated message. That string is exactly what a
non-developer would read as "an error in Java" — because it literally is one,
un-translated, surfacing through a boundary the app was never given a chance
to word.

This is not proof of the exact incident — GitHub did not yield a maintainer
root-cause explanation strong enough to cite as settled. It is strong enough to
justify what section 4 found on inspection of our own code, which does not
depend on Expo's issue tracker being right.

## 4. A real, verifiable bug in this codebase

`apps/mobile/src/sync.ts`, `database()`:

```ts
let handle: SqlDatabase | null = null;

export async function database(): Promise<SqlDatabase> {
  if (handle) return handle;

  const opened = await traced('db: open', () => SQLite.openDatabaseAsync(DATABASE));
  await opened.execAsync('PRAGMA journal_mode = WAL');
  const db = fromExpoSqlite(opened);
  await traced('db: migrate', () => migrate(db));

  handle = db;
  return db;
}
```

Its own comment states the intent correctly: *"Cached because every screen
wants it and opening SQLite twice in one process is how you get two
connections disagreeing about a write."* The guard achieves that for
**sequential** calls. It does not achieve it for **concurrent** ones.

`if (handle) return handle` is a check-then-act with no lock. Two callers that
invoke `database()` before either has progressed past that line will both see
`handle === null`, and both will call `SQLite.openDatabaseAsync(DATABASE)` —
two separate native handles opened against the same file, from the same
process, at once.

**And this is not a rare interleaving — it is the default cold-start path.**
On every launch:

- `App.tsx`'s mount effect calls `syncNow()` → `database()`.
- `TodayScreen` (the default tab, mounted in the same tree) calls
  `loadToday()` → `database()`.

Both fire in the same commit. Both are synchronous up to their first `await`.
Both reach the `if (handle)` check before either has set it. This has been
true since `SyncPanel` and `TodayScreen` first coexisted, and got a second
concurrent entry point this session when `HistoryScreen` and `DayScreen` were
added, each with their own mount-time `database()` call — which raises how
often the race window is hit without changing whether it exists.

Two native SQLite connections opened concurrently against one file, one of
them mid-migration while the other starts using it, is exactly the kind of
state Android's `expo-sqlite` binding is reported (§3) to surface as a raw
`NullPointerException` from `NativeDatabase.*Async` — intermittently, which
matches "sometimes" rather than "always" being the complaint.

**This is worth fixing regardless of whether it is proven to be the exact
incident.** Two concurrent opens of one SQLite file from one process is a bug
on its own terms.

### The fix

Memoize the *in-flight promise*, not only the resolved value, so every
concurrent caller during the opening window awaits the same attempt instead of
starting a second one:

```ts
let handle: SqlDatabase | null = null;
let opening: Promise<SqlDatabase> | null = null;

export async function database(): Promise<SqlDatabase> {
  if (handle) return handle;
  if (opening) return opening;

  opening = (async () => {
    const opened = await traced('db: open', () => SQLite.openDatabaseAsync(DATABASE));
    await opened.execAsync('PRAGMA journal_mode = WAL');
    const db = fromExpoSqlite(opened);
    await traced('db: migrate', () => migrate(db));
    handle = db;
    return db;
  })();

  try {
    return await opening;
  } finally {
    opening = null;
  }
}
```

`opening` is assigned synchronously, before any `await`, so the second caller
in the same tick sees it set and awaits the first caller's attempt rather than
racing it. The `finally` clears it so a failed open can be retried on the next
call rather than being stuck rejecting forever.

### What would confirm it

1. Add a one-line log (or a `trace.ts` span) at the top of `database()`
   recording how many times it is *entered* versus how many times it actually
   calls `openDatabaseAsync` — on the current code these should differ on cold
   start, which alone confirms the race fires in practice, independent of
   whether it is the cause of the reported error.
2. Ship the fix, then watch `describe(cause)` output (now also captured by
   `trace.ts`'s `failed` field on any traced call) for whether the
   `NativeDatabase`-shaped message stops appearing.

## 5. Where the project actually is

For whoever picks this up next, so it does not have to be re-derived:

- **Decision made and recorded:** the phone is now the engine; the server is a
  replica. See [where-the-engine-runs.md](./where-the-engine-runs.md)
  (accepted) and [moving-the-engine.md](./moving-the-engine.md) (the phased
  plan and the open design questions it forces).
- **Phases 0–2 of that plan are done and installed on the test phone:**
  honest staleness reporting, a local copy of habits/events/windows via
  `GET /v1/export` + `snapshot.ts`, and `engine.ts` computing the day locally
  — verified byte-for-byte against a server-generated fixture
  (`__fixtures__/serverDay.ts`).
- **NFC taps count locally the instant they are captured** (`bindings.ts` +
  the `LocalRecorder` in `ingest.ts`), closing a regression phase 2 introduced
  where a tap counted in the totals before it could be found in the undo list.
- **The undo-list bug the user reported is fixed:** `loadEntries` now reads
  the local log (a superset of the server's) instead of asking the server,
  which is what made the newest, most-likely-to-be-wrong entry invisible to
  undo.
- **A history screen exists**: 14 days, computed locally, any day openable.
  Reading history is free (same generate-replay-close pass as today); writing
  to a day older than the 36-hour backfill window is deliberately **not**
  built yet — the UI says why rather than offering a button that fails.
- **Timing instrumentation exists** (`trace.ts` + `TracePanel`), always on,
  in-memory, ring-buffered. It already answered one real question this
  session (the "6 second Stickers screen" turned out to be two now-removed
  serial server round-trips, not a slow engine) and now also captures the
  message of anything that throws inside a traced span — which will catch a
  recurrence of this Java-shaped error automatically once instrumented calls
  reach the failure point.
- **A day's plan is frozen once materialised**, closing the retroactive-edit
  hazard without building the versioned-habit-config machinery that was
  originally planned — see moving-the-engine.md §3.4 for why the cheaper
  version is sufficient today and what it gives up.
- **576 tests pass** across the workspace as of this write-up. Typecheck and
  Metro bundle check are clean.
- **Nothing from this session is committed.** `git status` shows ~40 modified
  or new files with no commits since `b80be81`. This is a real risk on its
  own — not a task, a fact to act on before more work piles on top.

### What is still open, in the order it was prioritised

1. **This bug** — the `database()` race — because it is live on every cold
   start and plausibly the cause of an error the user has now hit twice.
2. Commit the outstanding work in sensible increments before continuing.
3. A deliberate-edit path for a day older than the 36-hour backfill window,
   on both the phone and the server — the piece that makes history not just
   readable but correctable, which was the second half of what was asked for.
4. Habit CRUD in the app (create, rename, retarget, archive with
   confirmation) — the server already has the routes; nothing in the app
   calls them.
5. Phase 3 of moving-the-engine.md: local reminders scheduled from the day's
   windows, replacing the server's push scheduler.
6. A known, low-stakes defect: `TracePanel`'s nesting indication (the `·`
   prefix) is wrong under concurrency, because it is driven by a single
   shared depth counter and `Promise.all` interleaves spans. The *timings*
   are correct — only the visual nesting misleads. Low priority; noted so it
   is not mistaken for a new bug later.

---

## 6. Recommendation on how to work the next stretch

The user asked, in the message that produced this document, for the next
conversation to spread work across models by task complexity rather than
running everything at one effort level. That maps cleanly onto the list
above:

| Task | Why this tier |
|---|---|
| The `database()` fix itself | Small, fully specified above — a fast model can apply it verbatim and re-run the test suite. |
| Committing ~40 files in sensible increments | Mechanical once the diff is understood; needs judgment about where to draw commit boundaries, not deep reasoning. |
| Deliberate-edit path for old days | Touches both `apps/api` and `apps/mobile`, and has a real design question (what does "I mean this" look like as a request, and how does the server's `backfill_hours` check get bypassed without becoming a way to fabricate arbitrary history) — worth a higher-effort pass. |
| Habit CRUD in the app | Mostly wiring existing server routes into screens that do not exist yet — moderate. |
| Local reminders (phase 3) | Touches native Android (`AlarmManager`) the way the earlier reminder spike did — worth the higher tier, and worth reading `android-src/ReminderSpike.kt` first since the measurements are already done. |
| Trace panel depth fix | Small and self-contained. |

A reasonable split: dispatch the `database()` fix and the commit pass first,
in parallel or back to back, on a fast/cheap model, verified by the existing
test suite and a device install. Once the repo is at a clean, committed
baseline, take on the deliberate-edit path and phase 3 at higher effort,
since both involve real design decisions rather than applying a known fix.

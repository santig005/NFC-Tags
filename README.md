# NFC Tags

*English · [Español](README.es.md)*

An Android habit tracker you log by tapping an NFC sticker, with reminders only for
what you have not covered yet. The interesting part is the engine: a pure TypeScript
package that runs on the phone, splits a goal into time windows, decides what a tap
means and plans the day's reminders.

![Three app screens: Today, with hydration 500 ml behind; the hydration habit with two NFC entries; and a month of habits as a daily grid](docs/images/app.png)

*The app's own screens and engine, rendered in a browser through
react-native-web, with the habits from
[`profiles/example.json`](profiles/example.json) and a made-up log. On a phone the
fonts and icons differ.*

## What it does

- **Tap to log.** A sticker on a bottle logs a glass of water. The tap is captured
  in a small Kotlin activity, with no browser or app screen in between.
- **Six kinds of habit**: a daily amount, a deadline, fixed times, a ceiling, every
  N days, and N times a week or month.
- **Reminders only for what is still owed.** Getting ahead cancels the later ones.
  There are quiet hours and caps per window and per day.
- **Today, history, corrections and undo.** Past days can be corrected, and changing
  a goal keeps the old goal for the days before it.
- **Write and check stickers from the app.** A sticker holds only an opaque id, so
  it can be moved to another habit without rewriting the chip.

## From tap to reminder

```mermaid
flowchart TD
    sticker(["NFC sticker: an opaque tag id"]) --> tap["TapActivity (Kotlin)"]
    tap --> feedback["Vibrates and shows a notification"]
    tap --> spool[/"Spool: one JSON file per tap"/]
    spool -->|"app opened, or background job"| ingest["ingest.ts"]
    ingest --> log[("SQLite on the phone: event log and send queue")]
    manual["Entry logged by hand"] --> log
    log --> core["packages/core: windows, progress, reminder plan"]
    core --> screens["Today and History"]
    core --> alarms["Android alarms, only for what is still owed"]
    log <-.->|"profile on the first sync, then a copy of the log"| api["apps/api"]
```

## Engineering decisions

**The core is pure.** [`packages/core`](packages/core/src) has no dependencies, does
no I/O and never reads the clock: `now` is always an argument. The same code runs on
the phone, on the server and in the tests, and testing "it is 23:50 on a Sunday"
needs no mocks.

**Windows are the plan, events are the record.** A goal becomes concrete windows
([`generate.ts`](packages/core/src/windows/generate.ts)) and "behind" counts only the
ones that have already closed ([`progress.ts`](packages/core/src/progress.ts)).
Surplus flows into later windows
([`applyEvent.ts`](packages/core/src/apply/applyEvent.ts)), so drinking ahead of
schedule is never read as falling behind.

**A tap can be delivered twice and counted once.** Kotlin creates the event id at the
moment of the tap. Ingest [appends first and deletes the file
second](apps/mobile/src/ingest.ts), so a crash between the two replays the tap rather
than losing it, and the repeated id is ignored. A sticker read twice in a row is a
separate rule, based on time.

**Reminders are a plan, not a poll.** A phone app is not running most of the day, so
[`planReminders`](packages/core/src/schedule.ts) works out all of today's alarms at
once and [`reconcile`](apps/mobile/src/reminders.ts) changes only the ones that
differ from what Android already holds. The server's older tick-based evaluator
shares the same rules, and [a test](packages/core/src/reminders.agreement.test.ts)
sweeps a day minute by minute to check that they agree.

**One engine, not two.** The server used to own the state. It moved to the phone after
a sleeping laptop left the app showing the previous day's numbers
([the decision](docs/where-the-engine-runs.md)). The API is now being retired, and
[a CI check](scripts/check-boundaries.mjs) stops it from gaining new imports of the
core.

## Try the engine

No phone needed. After `pnpm install && pnpm build`, save this as `demo.mjs` in the
repository root and run `node demo.mjs`:

```js
import { readFileSync } from 'node:fs';
import { applyEvent, generateWindows, planReminders, toInstant } from './packages/core/dist/index.js';

const { timezone, habits } = JSON.parse(readFileSync('profiles/example.json', 'utf8'));
const habit = { ...habits[0], id: 'hydration' }; // 2.5 L a day, in steps of 500 ml
const day = '2026-08-20';
const now = toInstant(day, '07:25', timezone);
const event = { client_event_id: 'tap-1', source: 'nfc', occurred_at: now, value: 1000 };

const windows = generateWindows({ habit, localDate: day, timezone }).map((window) => ({
  ...window, id: `w${window.index}`, habit_id: habit.id, filled_value: 0, status: 'pending',
}));
const reminders = (windows) =>
  planReminders({ habit, windows, now, timezone, localDate: day, today: day })
    .map(({ at }) => new Date(at).toLocaleTimeString('en-GB', { timeZone: timezone, timeStyle: 'short' }))
    .join(' ');

console.log('nothing logged ', reminders(windows));
console.log('1 L at 07:25   ', reminders(applyEvent({ habit, windows, event, now }).windows));
console.log('same tap again ', applyEvent({ habit, windows, event, now, recentEvents: [event] }).reason);
```

```
nothing logged  09:51 12:27 15:03 17:39
1 L at 07:25    15:03 17:39 20:15
same tap again  idempotent
```

One litre covers the first two windows, so their reminders disappear. The habit allows
four reminders a day, which is why 20:15 now fits.

## Running it

Requires Node 20+ and pnpm.

```bash
pnpm install
pnpm verify    # build, typecheck, tests, lint and the boundary check
```

`pnpm verify` passes with **973 tests**: 235 in core, 47 in schemas, 61 in client, 225
in the API and 405 in the app. The app's SQL is tested against a real SQLite.

**The Android app** needs Java 17, the Android SDK and a phone with NFC. There is no
published APK. [`apps/mobile/README.md`](apps/mobile/README.md) has the build steps and
the settings that decide which stickers the app answers to.

**The API** runs locally on SQLite. A new phone needs it once, to receive its habits,
timezone and quiet hours; after that sync the app works without it.

```bash
cp profiles/example.json profiles/mine.json    # gitignored; edit to taste
cd apps/api
cp .env.example .env
pnpm seed ../../profiles/mine.json "My phone"  # prints a device token and tag ids
pnpm dev
```

A tap is then one request:

```bash
curl -X POST http://localhost:8787/v1/events \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"client_event_id":"'"$(node -p 'crypto.randomUUID()')"'","tag_id":"<tag id>","source":"nfc"}'
```

## Status and limitations

A personal project, built for one user and still changing.

- **Android only.** iOS is designed for but not built.
- **A new install needs the API once.** Until that first sync the phone has no timezone
  or day boundary, so habits created on it do not appear on Today.
- **A tap is counted when the app next runs**: on opening it, or in a background job
  that Android runs every 15 minutes at best. Until then, a reminder for something you
  just tapped can still fire.
- **No off-device backup yet.** The snapshot and restore code is written and tested, but
  nothing uploads it, so the phone may hold the only copy.
- **Known engine bugs**: times that fall inside a daylight-saving change resolve to the
  wrong hour, and a "ceiling" habit reports its unused allowance as a shortfall. These
  and others are in [what-the-engine-gets-wrong.md](docs/what-the-engine-gets-wrong.md).
- **The daily reminder cap restarts** whenever the day is replanned, so it can be
  exceeded.

On a Pixel 9a, the last recorded cold start took 91 ms from process start to
confirmation, against a 300 ms budget. That is one phone, measured on 23 August 2026
([protocol](apps/mobile/README.md)).

## Layout

```
packages/core      the engine: windows, taps, progress, reminders
packages/schemas   zod contracts shared by the app and the API, plus a JSON Schema
packages/client    API client and offline send queue
apps/mobile        Expo app; the Kotlin tap path is in android-src/
apps/api           Hono + SQLite API, being retired
profiles/          example habit setup
docs/              design notes and decisions
```

[docs/README.md](docs/README.md) says which of the design notes are worth reading first.

## License

[MIT](LICENSE)

# NFC Tags — tap-driven habit tracking

Tap a sticker, log a habit. Get reminded only when you are actually behind.

Logging a habit by tapping an NFC tag is already possible with off-the-shelf tools.
What does not exist is the part that makes it useful: an engine that spreads a daily
goal into time windows, notices when you have fallen behind, reminds you then — and
stays quiet when you are on track or ahead.

That engine is what this project is.

## Status

The engine, the validation contracts, the API and the reminder scheduler are
implemented and tested. You can already write tags, tap them, get correct
progress back, edit goals and read a day-by-day history. Push delivery is a
stub, and the landing page and mobile app are next.

**[docs/status.md](docs/status.md) is the shortest path into the work** — what
exists, which decisions are load-bearing, what is missing, and what comes next.

## Documentation

- [docs/status.md](docs/status.md) — where the work stands, and what is next
- [docs/research.md](docs/research.md) — what NFC can and cannot do on iOS and
  Android, what already exists, and the constraints that are not negotiable
- [docs/design.md](docs/design.md) — domain model, window engine, reminder engine,
  API contracts, platform ingest and phases

## Layout

```
packages/core      pure domain engine — no I/O, no ambient clock
packages/schemas   shared validation contracts (zod) + generated JSON Schema
apps/api           Hono + SQLite: ingest, windows, progress
apps/mobile        Expo app, Android first (next)
profiles/          declarative account seeds; only example.json is tracked
```

Storage is SQLite for now. Every instant is stored as epoch milliseconds and all
SQL lives in the service layer, so moving to Postgres is a schema swap rather
than a rewrite.

## Design rules

1. **The tag is dumb.** It carries an opaque id and nothing else, so a sticker can
   be reassigned to a different habit without rewriting the chip — and a cloned tag
   is worthless without a device token.
2. **Nothing personal in the code.** Schedules, goals and tag ids are runtime data.
   The repository is safe to make public as-is.
3. **The core is pure.** No I/O, and `now` is always a parameter. The engine is
   testable without mocks and reusable by any client.
4. **A tap is never lost.** Every ingest path is idempotent and queueable.
5. **Silence is a feature.** Rate limits and auto-muting are part of the design,
   not a later patch.

## Development

```bash
pnpm install
pnpm test        # 253 tests
pnpm typecheck
pnpm build
```

Requires Node 20+ and pnpm.

### Running it

Copy a profile, seed an account, start the API:

```bash
cp profiles/example.json profiles/mine.json   # edit to taste — gitignored
cd apps/api
cp .env.example .env
pnpm seed ../../profiles/mine.json "My phone"
pnpm dev
```

The seed prints a device token (once) and a tag id per habit. Write
`https://<host>/t/<tag id>` to a sticker, then a tap is:

```bash
curl -X POST http://localhost:8787/v1/events \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"client_event_id":"'"$(uuidgen)"'","tag_id":"<tag id>","source":"nfc"}'
```

Regenerate the profile JSON Schema after changing the zod definitions:

```bash
pnpm --filter @nfc-tags/schemas emit:json-schema
```

## License

MIT

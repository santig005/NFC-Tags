# NFC Tags — tap-driven habit tracking

Tap a sticker, log a habit. Get reminded only when you are actually behind.

Logging a habit by tapping an NFC tag is already possible with off-the-shelf tools.
What does not exist is the part that makes it useful: an engine that spreads a daily
goal into time windows, notices when you have fallen behind, reminds you then — and
stays quiet when you are on track or ahead.

That engine is what this project is.

## Status

Early. `packages/core` (the domain engine) and `packages/schemas` (the shared
validation contracts) are implemented and tested. The API, the mobile app and
the tag tooling are next.

## Documentation

- [docs/research.md](docs/research.md) — what NFC can and cannot do on iOS and
  Android, what already exists, and the constraints that are not negotiable
- [docs/design.md](docs/design.md) — domain model, window engine, reminder engine,
  API contracts, platform ingest and phases

## Layout

```
packages/core      pure domain engine — no I/O, no ambient clock
packages/schemas   shared validation contracts (zod) + generated JSON Schema
apps/api           backend + scheduler (next)
apps/mobile        Expo app, Android first (next)
profiles/          declarative account seeds; only example.json is tracked
```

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
pnpm test        # 97 tests
pnpm typecheck
pnpm build
```

Regenerate the profile JSON Schema after changing the zod definitions:

```bash
pnpm --filter @nfc-tags/schemas emit:json-schema
```

Requires Node 20+ and pnpm.

## License

MIT

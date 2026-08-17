/**
 * Where a re-spread dates itself.
 *
 * Twice in this codebase a value that is already recorded has to be pushed back
 * through the cascade: after an undo, and after a goal changes. Neither is a new
 * event, so neither has an instant of its own — one has to be synthesised, and
 * whatever is chosen lands in `satisfied_at` on every window it refills.
 *
 * `now` is the obvious choice and it is wrong. It was harmless only while past
 * days could not be edited at all: correct a day in July, undo something on it
 * in August, and July's windows are stamped as satisfied in August. The end of
 * the window set is the honest answer — the value is known to have landed inside
 * the day, and nothing here can say where inside it.
 *
 * The second half of the argument is the guard, and the two cannot be separated:
 * a re-spread dated to a past day is `backfill_too_old` to a `now`-guarded
 * `applyEvent`, which rejects it and silently leaves a day with real entries in
 * it reading as zero. Dating it correctly *requires* waiving the guards, which
 * is right in any case — these values were accepted when they arrived, and
 * re-spreading them is not a new claim.
 */

import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { events, habits, users, windows } from '../src/db/schema.js';
import { rebuildWindows } from '../src/services/habits.js';
import { ensureWindows } from '../src/services/windows.js';
import { at, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const HOUR = 60 * 60 * 1000;
const NOW = at('08:00');

/** Two days back, and past the 36-hour horizon. */
const PAST_DATE = '2026-07-26';

const harness = (): Harness => createHarness({ now: NOW, seededAt: NOW - 14 * 24 * HOUR });

function rowsOf(h: Harness, localDate: string) {
  return h.db
    .select()
    .from(windows)
    .where(eq(windows.localDate, localDate))
    .orderBy(windows.idx)
    .all();
}

function seeded(h: Harness) {
  const user = h.db.select().from(users).all()[0];
  const habit = h.db.select().from(habits).where(eq(habits.key, 'hydration')).get();
  if (!user || !habit) throw new Error('harness seeded nothing');
  return { user, habit };
}

describe('the goal-edit re-spread', () => {
  /**
   * A past day with entries on it, materialised as it was lived.
   *
   * The entries go in directly rather than through the endpoint: what is under
   * test is `rebuildWindows`, and routing through `POST /v1/events` would make
   * the test depend on the correction path as well.
   */
  function livedDay(h: Harness, localDate: string, amounts: number[]) {
    const { user, habit } = seeded(h);
    ensureWindows(h.db, user, habit, localDate);

    const dayStart = at('04:00') - 2 * 24 * HOUR;
    amounts.forEach((value, index) => {
      h.db
        .insert(events)
        .values({
          id: `seed-${index}-${localDate}`,
          userId: user.id,
          habitId: habit.id,
          value,
          occurredAt: dayStart + (index + 4) * HOUR,
          receivedAt: dayStart + (index + 4) * HOUR,
          source: 'nfc',
          clientEventId: nextClientEventId(),
          status: 'applied',
          allocations: [],
        })
        .run();
    });

    return { user, habit };
  }

  it('dates what it refills to the day it belongs to, not to the present', async () => {
    const h = harness();
    const { user, habit } = livedDay(h, PAST_DATE, [500, 500, 500]);

    rebuildWindows(h.db, user, habit, PAST_DATE, NOW);

    const satisfied = rowsOf(h, PAST_DATE).filter((row) => row.satisfiedAt !== null);
    expect(satisfied.length).toBeGreaterThan(0);
    for (const row of satisfied) {
      // Inside the day it is filed under. Stamped with `now` these would all sit
      // two days later, in the column a calendar would read.
      expect(row.satisfiedAt).toBeLessThanOrEqual(
        Math.max(...rowsOf(h, PAST_DATE).map((w) => w.dueAt)),
      );
      expect(row.satisfiedAt).toBeLessThan(NOW);
    }
  });

  it('does not zero a past day it cannot date to the present', async () => {
    // This one passes before the fix and exists to fail on half of it. Dating
    // the re-spread to the day makes it stale to a `now`-guarded `applyEvent`,
    // which rejects it as `backfill_too_old` and returns — after the reset loop
    // has already emptied every window. That turns a cosmetic wrong timestamp
    // into a day with real entries in it reading as zero.
    const h = harness();
    const { user, habit } = livedDay(h, PAST_DATE, [500, 500, 500]);

    rebuildWindows(h.db, user, habit, PAST_DATE, NOW);

    const filled = rowsOf(h, PAST_DATE).reduce((sum, row) => sum + row.filledValue, 0);
    expect(filled).toBe(1500);
  });

  it('still re-spreads a day that is happening now', async () => {
    // The path that is live today, unchanged: an edit to today's goal.
    const h = harness();
    const { user, habit } = seeded(h);
    await h.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
      value: 1000,
    });

    rebuildWindows(h.db, user, habit, '2026-07-28', NOW);

    const filled = rowsOf(h, '2026-07-28').reduce((sum, row) => sum + row.filledValue, 0);
    expect(filled).toBe(1000);
  });
});

describe('the void re-spread', () => {
  it('dates what it refills to the day, which is the fix 2e05ce8 landed', async () => {
    // The regression test that commit did not come with. Two entries on a past
    // day, one taken back — the remaining one is re-spread, and its landing has
    // to be stamped inside the day rather than at the moment of the undo.
    const h = harness();
    const { user, habit } = seeded(h);
    ensureWindows(h.db, user, habit, PAST_DATE);

    const envelope = {
      for_date: PAST_DATE,
      entered_at: new Date(NOW).toISOString(),
    };
    const occurredAt = new Date(at('10:00') - 2 * 24 * HOUR).toISOString();

    const first = nextClientEventId();
    await h.post('/v1/events', {
      client_event_id: first,
      habit_key: 'hydration',
      source: 'manual',
      value: 500,
      occurred_at: occurredAt,
      correction: envelope,
    });
    await h.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
      value: 500,
      occurred_at: occurredAt,
      correction: envelope,
    });

    await h.post(`/v1/events/${first}/void`, {});

    const stamped = h.db
      .select()
      .from(windows)
      .where(and(eq(windows.localDate, PAST_DATE), eq(windows.status, 'satisfied')))
      .all();

    expect(stamped.length).toBeGreaterThan(0);
    for (const row of stamped) {
      expect(row.satisfiedAt).toBeLessThan(NOW);
    }
  });
});

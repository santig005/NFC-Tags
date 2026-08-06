/**
 * What a `periodic` schedule counts its interval from.
 *
 * A window is only generated once the interval since the last completion has
 * elapsed, so the anchor decides whether a day has a window at all. Getting it
 * wrong produces the quietest possible failure: an empty plan, which reads
 * exactly like the legitimate "not due yet" and leaves any entry logged that day
 * with nowhere to land.
 *
 * Reachable here because a correction materialises whatever past day it is dated
 * to, and reachable far more often on the phone, where a calendar generates a
 * month of past days at a time — which is why goals-that-evolve §5.1 calls it a
 * prerequisite rather than a follow-up.
 */

import { describe, it, expect } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { habits, windows } from '../src/db/schema.js';
import { ensureWindows } from '../src/services/windows.js';
import { at, createHarness } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const HOUR = 60 * 60 * 1000;
const NOW = at('08:00');

/** Seeded a month back, so no day under test predates the account. */
const harness = (): Harness => createHarness({ now: NOW, seededAt: NOW - 30 * 24 * HOUR });

async function bedsheets(h: Harness) {
  await h.post('/v1/habits', {
    key: 'bedsheets',
    name: 'Bedsheets',
    type: 'periodic',
    schedule: { kind: 'periodic', every_days: 7, preferred_time: '10:00' },
  });

  const row = h.db.select().from(habits).where(eq(habits.key, 'bedsheets')).get();
  if (!row) throw new Error('the habit was not created');
  return row;
}

/** Materialises a day and records it as done, the way a lived day ends up. */
function completed(h: Harness, habit: Awaited<ReturnType<typeof bedsheets>>, date: string) {
  const user = { id: habit.userId, timezone: 'America/Bogota', dayStart: '04:00' } as never;
  ensureWindows(h.db, user, habit, date);
  h.db
    .update(windows)
    .set({ status: 'satisfied' })
    .where(and(eq(windows.habitId, habit.id), eq(windows.localDate, date)))
    .run();
}

function plan(h: Harness, habit: Awaited<ReturnType<typeof bedsheets>>, date: string) {
  const user = { id: habit.userId, timezone: 'America/Bogota', dayStart: '04:00' } as never;
  return ensureWindows(h.db, user, habit, date);
}

describe('the anchor of a periodic habit', () => {
  it('is not decided by a completion that came after the day', async () => {
    const h = harness();
    const habit = await bedsheets(h);

    // The ordinary state of affairs: the habit was done recently.
    completed(h, habit, '2026-07-26');

    // Now look at a day well before that, as a calendar scrolling back does.
    // Anchored on the 26th the interval reads as negative — shorter than seven,
    // so the habit reports as not applying on a day it plainly did.
    expect(plan(h, habit, '2026-07-12')).toHaveLength(1);
  });

  it('is the last completion before the day, not the last one there is', async () => {
    const h = harness();
    const habit = await bedsheets(h);

    completed(h, habit, '2026-07-15');
    completed(h, habit, '2026-07-26');

    // Five days after the 15th, on a seven-day interval: not due. Discarding the
    // future anchor is not enough to get here — that only makes the habit read
    // as never completed, which comes back due. It takes the 15th.
    expect(plan(h, habit, '2026-07-20')).toEqual([]);
  });

  it('still generates the window of the day that was completed', async () => {
    const h = harness();
    const habit = await bedsheets(h);

    completed(h, habit, '2026-07-15');

    // Strictly before, never on. A day cannot be disqualified by its own
    // completion, or materialising it would erase the thing it records.
    const rows = h.db
      .select()
      .from(windows)
      .where(and(eq(windows.habitId, habit.id), eq(windows.localDate, '2026-07-15')))
      .all();
    expect(rows).toHaveLength(1);
  });

  it('keeps saying nothing inside the interval', async () => {
    // The guard must not become "always due".
    const h = harness();
    const habit = await bedsheets(h);

    completed(h, habit, '2026-07-24');

    expect(plan(h, habit, '2026-07-27')).toEqual([]);
    expect(plan(h, habit, '2026-07-31')).toHaveLength(1);
  });
});

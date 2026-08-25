/**
 * The plan the phone leaves behind for something that will still be awake.
 *
 * Everything here is about the app not being alive at any of the moments it is
 * describing. It writes the whole day at once, and whatever it gets wrong will
 * be wrong hours later with nothing running to notice.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { NOW, SNAPSHOT } from './__fixtures__/serverDay';
import { migrate } from './migrations';
import type { ReminderEntry, ReminderPlan, ReminderScheduler } from './reminders';
import { couldChangeToday, planToday, reconcile } from './reminders';
import { importSnapshot } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';

function inMemory(): SqlDatabase {
  const db = new Database(':memory:');
  return {
    async execute(sql: string) {
      db.exec(sql);
    },
    async run(sql: string, params: SqlValue[] = []) {
      db.prepare(sql).run(...params);
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
  };
}

/** The fixture, with wind-down asking to be nudged at a wall-clock time. */
function nudging(over: Record<string, unknown> = {}): ExportResponse {
  return {
    ...SNAPSHOT,
    habits: SNAPSHOT.habits.map((habit) =>
      habit.definition.key === 'wind-down'
        ? {
            ...habit,
            definition: {
              ...habit.definition,
              reminders: { at: ['20:45'], offsets_minutes: [0], ...over },
            },
          }
        : habit,
    ),
  } as ExportResponse;
}

/**
 * The fixture with a weekly quota added, which nothing else in it exercises.
 *
 * `target` decides the pace, and the pace decides the cadence: the fixture's day
 * is a Tuesday with six days left in the week, so three sessions owed is
 * comfortable and six means every remaining day is needed.
 */
function withQuota(target = 3): ExportResponse {
  return {
    ...SNAPSHOT,
    habits: [
      ...SNAPSHOT.habits,
      {
        id: 'b6b1f0de-2a3c-4f8e-9c07-5d1e2f3a4b5c',
        archived_at: null,
        // Before the period began, deliberately: a habit created mid-period has
        // no window for it at all (`rebuildDay`'s creation guard), which is its
        // own defect and not the one under test here.
        created_at: '2026-07-20T05:00:00.000Z',
        definition: {
          key: 'gym',
          name: 'Gym',
          type: 'quota',
          unit: 'session',
          target_value: null,
          step_value: 1,
          schedule: {
            kind: 'quota',
            period: 'week',
            target_count: target,
            preferred_time: '18:00',
          },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
          reminders: { offsets_minutes: [0], max_per_day: 1 },
        },
      },
    ],
  } as ExportResponse;
}

/** That quota, met on the first day of the period and undone this morning. */
function withUndoneSession(): ExportResponse {
  const base = withQuota(1);

  return {
    ...base,
    events: [
      ...base.events,
      {
        client_event_id: 'test-event-gym-0001',
        habit_key: 'gym',
        source: 'manual',
        occurred_at: '2026-07-27T23:00:00.000Z',
        value: 1,
        voided_at: '2026-07-28T14:00:00.000Z',
        corrected_for: null,
        entered_at: null,
      },
    ],
  } as ExportResponse;
}

describe('planning today', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('names the habit, because a nudge saying nothing is an interruption', async () => {
    await importSnapshot(db, nudging(), NOW);
    const plan = await planToday(db, NOW);

    const entry = plan.entries.find((row) => row.habit_key === 'wind-down');
    expect(entry?.title).toBe('Wind-down routine');
  });

  it('carries the day it covers, so a stale plan is visible', async () => {
    await importSnapshot(db, nudging(), NOW);
    const plan = await planToday(db, NOW);

    expect(plan.local_date).toBe('2026-07-28');
    expect(plan.planned_at).toBe(NOW);
  });

  it('says what is still owed when there is an amount to say', async () => {
    // A nudge that can be acted on without opening anything is the difference
    // between a reminder and an interruption.
    const withHydration = {
      ...SNAPSHOT,
      habits: SNAPSHOT.habits.map((habit) =>
        habit.definition.key === 'hydration'
          ? {
              ...habit,
              definition: {
                ...habit.definition,
                reminders: { at: ['23:00'], offsets_minutes: [0] },
              },
            }
          : habit,
      ),
    } as ExportResponse;

    await importSnapshot(db, withHydration, NOW);
    const plan = await planToday(db, NOW);

    expect(plan.entries.find((row) => row.habit_key === 'hydration')?.body).toBe(
      'Still time for 500 ml.',
    );
  });

  it('offers the amount without claiming it is all the day is missing', async () => {
    // The day's goal is 2 L in steps of 800, which splits 800, 800, 400, and
    // nothing has been logged. The last window's nudge can invite 400 ml — that
    // is what one tap records — but the day is missing 2000, so wording it as
    // what is left of today would be off by 1.6 L.
    const uneven = {
      ...SNAPSHOT,
      habits: SNAPSHOT.habits.map((habit) =>
        habit.definition.key === 'hydration'
          ? {
              ...habit,
              definition: {
                ...habit.definition,
                target_value: 2000,
                step_value: 800,
                reminders: { offsets_minutes: [15] },
              },
            }
          : habit,
      ),
      events: SNAPSHOT.events.filter((event) => event.habit_key !== 'hydration'),
    } as ExportResponse;

    await importSnapshot(db, uneven, NOW);
    const plan = await planToday(db, NOW);

    const entry = plan.entries.find((row) => row.habit_key === 'hydration');
    expect(entry?.body).toBe('Still time for 400 ml.');
    expect(entry?.body).not.toContain('today');
  });

  it('plans nothing at all before a first sync', async () => {
    // No habits and no profile. "I do not know" and "nothing today" have to look
    // the same here, because the only safe reading of either is to register
    // nothing.
    const plan = await planToday(db, NOW);

    expect(plan.entries).toEqual([]);
    expect(plan.local_date).toBe('');
  });

  it('leaves a habit with no reminder config out of it', async () => {
    await importSnapshot(db, SNAPSHOT, NOW);
    const plan = await planToday(db, NOW);

    expect(plan.entries).toEqual([]);
  });

  it('is in time order, so the reader does not have to sort', async () => {
    await importSnapshot(db, nudging({ at: ['22:00', '20:45', '21:30'] }), NOW);
    const plan = await planToday(db, NOW);

    const times = plan.entries.map((entry) => entry.at);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('drops what quiet hours cover rather than moving it', async () => {
    // Deferring it to the end of the quiet window turns tonight's reminder into
    // tomorrow morning's notification about yesterday, which is how an app's
    // notifications get turned off entirely.
    const quiet = nudging({ at: ['23:00'] });
    await importSnapshot(
      db,
      { ...quiet, profile: { ...quiet.profile, quiet_from: '22:30', quiet_to: '06:30' } },
      NOW,
    );

    expect((await planToday(db, NOW)).entries).toEqual([]);
  });

  it('keeps one that lands just before quiet hours start', async () => {
    // The boundary matters more than the middle: a nudge at 22:00 is the last
    // useful one of the evening, and losing it to an off-by-one would look like
    // the feature simply not working.
    const quiet = nudging({ at: ['22:00'] });
    await importSnapshot(
      db,
      { ...quiet, profile: { ...quiet.profile, quiet_from: '22:30', quiet_to: '06:30' } },
      NOW,
    );

    expect((await planToday(db, NOW)).entries).toHaveLength(1);
  });

  it('gives every entry an identity that moves when the alarm does', async () => {
    // Reconciliation is keyed on this, so two alarms sharing an id would make
    // one of them unregisterable.
    await importSnapshot(db, nudging({ at: ['20:45', '21:30'] }), NOW);
    const { entries } = await planToday(db, NOW);

    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    expect(entries.every((entry) => entry.id.endsWith(String(entry.at)))).toBe(true);
  });
});

describe('planning a quota', () => {
  const gymEntries = async (snapshot: ExportResponse) => {
    const db = inMemory();
    await migrate(db);
    await importSnapshot(db, snapshot, NOW);
    return (await planToday(db, NOW)).entries.filter((row) => row.habit_key === 'gym');
  };

  it('nudges today, rather than at the moment the week runs out', async () => {
    // A quota's window is due at the end of the period, so an offset from it is
    // an alarm the moment the week is already over — which is what the phone
    // planned until the two rule sets were merged. What it deserves instead is a
    // nudge anchored to an hour when going is still possible.
    const entries = await gymEntries(withQuota(6));

    expect(entries).toHaveLength(1);
    // 18:00 in Bogotá on the day being planned, not 2026-08-03.
    expect(entries[0]?.at).toBe(Date.UTC(2026, 6, 28, 23, 0));
  });

  it('talks about the period, because that is what is still open', async () => {
    // The suggested value on a quota nudge is what one tap would log, not what is
    // still owed, so naming an amount would name the wrong number.
    expect((await gymEntries(withQuota(6)))[0]?.body).toBe('Still time this week.');
  });

  it('spaces the nudges out, working the cadence back out of the log', async () => {
    // Three sessions with six days left is comfortable, and comfortable means
    // every third day. Yesterday was the first day of the week and the rules would
    // have nudged then, so today is not a day for it — and knowing that takes no
    // stored record of yesterday, only the log the rules were applied to.
    expect(await gymEntries(withQuota(3))).toEqual([]);
  });

  it('reads the log as it stood on each day, not as it stands now', async () => {
    // One session, logged and met on the first day of the week, undone this
    // morning. That day deserved no nudge and did not get one, so today's is the
    // first — and reading the entry's *current* undone flag would have invented a
    // nudge on Monday and spaced today's out on the strength of it.
    const entries = await gymEntries(withUndoneSession());

    expect(entries).toHaveLength(1);
    expect(entries[0]?.at).toBe(Date.UTC(2026, 6, 28, 23, 0));
  });
});

/** Records what it was asked to do, in the order it was asked. */
function fakeScheduler(held: { id: string; handle: string }[] = []) {
  const calls: string[] = [];
  const registered = [...held];

  const scheduler: ReminderScheduler & { calls: string[]; failOn?: string } = {
    calls,
    async scheduled() {
      return [...registered];
    },
    async schedule(entry: ReminderEntry) {
      if (scheduler.failOn === entry.id) throw new Error('platform said no');
      calls.push(`schedule:${entry.id}`);
      registered.push({ id: entry.id, handle: `handle-${entry.id}` });
    },
    async cancel(handle: string) {
      if (scheduler.failOn === handle) throw new Error('platform said no');
      calls.push(`cancel:${handle}`);
    },
  };

  return scheduler;
}

function planOf(...ids: string[]): ReminderPlan {
  return {
    planned_at: NOW,
    local_date: '2026-07-28',
    entries: ids.map((id, index) => ({
      id,
      at: NOW + (index + 1) * 60_000,
      habit_key: 'wind-down',
      title: 'Wind-down routine',
      body: 'Still open today.',
    })),
  };
}

describe('reconciling a plan with what is already registered', () => {
  it('registers everything when the system is holding nothing', async () => {
    const scheduler = fakeScheduler();
    const result = await reconcile(planOf('a', 'b'), scheduler);

    expect(result).toEqual({ scheduled: 2, cancelled: 0, unchanged: 0 });
  });

  it('leaves an alarm that is already correct alone', async () => {
    // A refresh runs on every sync and every log. Re-registering an unchanged
    // plan would rewrite the system's alarm table a dozen times a day for no
    // change, and each rewrite is a moment where the alarm does not exist.
    const scheduler = fakeScheduler([{ id: 'a', handle: 'handle-a' }]);
    const result = await reconcile(planOf('a'), scheduler);

    expect(result).toEqual({ scheduled: 0, cancelled: 0, unchanged: 1 });
    expect(scheduler.calls).toEqual([]);
  });

  it('retires one the day no longer deserves', async () => {
    const scheduler = fakeScheduler([
      { id: 'a', handle: 'handle-a' },
      { id: 'gone', handle: 'handle-gone' },
    ]);
    const result = await reconcile(planOf('a'), scheduler);

    expect(result).toEqual({ scheduled: 0, cancelled: 1, unchanged: 1 });
    expect(scheduler.calls).toEqual(['cancel:handle-gone']);
  });

  it('cancels before it schedules, so a moved alarm is never live twice', async () => {
    // The identity carries the instant, so moving a reminder is one retired and
    // one made. Doing it the other way round leaves a window where a phone that
    // gets reaped keeps both — and being nudged twice is what makes somebody
    // turn notifications off for good.
    const scheduler = fakeScheduler([{ id: 'old', handle: 'handle-old' }]);
    await reconcile(planOf('new'), scheduler);

    expect(scheduler.calls).toEqual(['cancel:handle-old', 'schedule:new']);
  });

  it('keeps going when the platform refuses one of them', async () => {
    // A half-registered plan is recovered by the next refresh; a thrown error
    // would take the whole sync down with it.
    const scheduler = fakeScheduler();
    scheduler.failOn = 'a';
    const result = await reconcile(planOf('a', 'b'), scheduler);

    expect(result).toEqual({ scheduled: 1, cancelled: 0, unchanged: 0 });
    expect(scheduler.calls).toEqual(['schedule:b']);
  });

  it('keeps going when a cancel fails, and does not count it', async () => {
    const scheduler = fakeScheduler([
      { id: 'gone', handle: 'handle-gone' },
      { id: 'also-gone', handle: 'handle-also-gone' },
    ]);
    scheduler.failOn = 'handle-gone';
    const result = await reconcile(planOf(), scheduler);

    expect(result).toEqual({ scheduled: 0, cancelled: 1, unchanged: 0 });
  });

  it('retires everything when the plan is empty', async () => {
    // The settled-day case, and the one that has to work: every window filled
    // means every remaining nudge is now wrong.
    const scheduler = fakeScheduler([{ id: 'a', handle: 'handle-a' }]);
    const result = await reconcile(planOf(), scheduler);

    expect(result).toEqual({ scheduled: 0, cancelled: 1, unchanged: 0 });
  });
});

describe('deciding whether a write is worth replanning for', () => {
  const madrid = { timezone: 'Europe/Madrid', dayStart: '00:00' };
  /** 2026-08-16 14:00 in Madrid. */
  const now = Date.UTC(2026, 7, 16, 12, 0);

  it('says yes for a write made today', () => {
    expect(couldChangeToday(madrid, now - 3 * 3600_000, now)).toBe(true);
  });

  it('says no for a correction to a day that has ended', () => {
    // The case the guard exists for: correcting March drags a whole day rebuild
    // behind it and cannot move a nudge about today.
    expect(couldChangeToday(madrid, Date.UTC(2026, 2, 3, 12, 0), now)).toBe(false);
  });

  it('reads a late-night write against the day start, not the calendar', () => {
    // Someone whose day starts at 04:00 logs at 01:30. That belongs to
    // yesterday, whose nudges are all long past — and the calendar date alone
    // would have called it tomorrow's business.
    const owl = { timezone: 'Europe/Madrid', dayStart: '04:00' };
    const atOneThirty = Date.UTC(2026, 7, 16, 23, 30); // 01:30 on the 17th, local

    expect(couldChangeToday(owl, atOneThirty, atOneThirty)).toBe(true);
    // And the same instant, seen from an afternoon that is a different day.
    expect(couldChangeToday(owl, atOneThirty, atOneThirty + 16 * 3600_000)).toBe(false);
  });

  it('holds across a timezone whose offset is not a whole hour', () => {
    const kolkata = { timezone: 'Asia/Kolkata', dayStart: '00:00' };
    const late = Date.UTC(2026, 7, 15, 19, 0); // 00:30 on the 16th, local

    expect(couldChangeToday(kolkata, late, late + 3600_000)).toBe(true);
    expect(couldChangeToday(kolkata, late - 2 * 3600_000, late)).toBe(false);
  });
});

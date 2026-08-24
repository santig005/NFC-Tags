import type { TodayHabit, TodayWindow } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import {
  axisReference,
  dayAxis,
  editabilityOf,
  fillOf,
  freshnessOf,
  logStepOf,
  noticeFor,
  noticeShape,
  paceOf,
  stateOf,
  stripSaysSomething,
  summariseDay,
  untilLabel,
} from './day';

const DAY = Date.parse('2026-07-28T12:00:00-05:00');
const at = (hour: number, minute = 0): number => DAY + (hour - 12) * 3_600_000 + minute * 60_000;

function window(index: number, opens: number, due: number, over: Partial<TodayWindow> = {}) {
  return {
    id: `w-${index}`,
    index,
    opens_at: new Date(opens).toISOString(),
    due_at: new Date(due).toISOString(),
    expected_value: 500,
    filled_value: 0,
    status: 'pending',
    ...over,
  } as TodayWindow;
}

function habit(over: Partial<TodayHabit> & { key?: string } = {}): TodayHabit {
  const { key = 'hydration', ...rest } = over;
  return {
    habit: { key, name: key },
    progress: {
      done: 0,
      target: 2500,
      unit: 'ml',
      behind_by: 0,
      remaining: 2500,
      next_due_at: new Date(at(17)).toISOString(),
      windows_satisfied: 0,
      windows_total: 2,
    },
    message: 'nothing yet',
    current_window_id: 'w-0',
    streak_days: 0,
    windows: [window(0, at(7), at(13)), window(1, at(13), at(20))],
    ...rest,
  } as TodayHabit;
}

describe('stateOf', () => {
  it('calls a habit done when every window is settled', () => {
    const entry = habit({
      windows: [
        window(0, at(7), at(13), { status: 'satisfied' }),
        // Skipped is settled too: the escape hatch must not paint the day red.
        window(1, at(13), at(20), { status: 'skipped' }),
      ],
    });

    expect(stateOf(entry, at(16))).toBe('done');
  });

  it('puts being behind above having time left', () => {
    // Both are true at once — a window expired unfilled and another is open.
    // The one that asks for something now is the one that decides the state.
    const entry = habit({
      progress: { ...habit().progress, behind_by: 500 },
      windows: [window(0, at(7), at(13), { status: 'missed' }), window(1, at(13), at(20))],
    });

    expect(stateOf(entry, at(16))).toBe('behind');
  });

  it('is open while any window can still be filled', () => {
    expect(stateOf(habit(), at(16))).toBe('open');
  });

  it('is missed once the last deadline has passed with nothing owed', () => {
    // Not behind, because a check-off habit expects no amount — but the day is
    // over and it never happened.
    const entry = habit({
      windows: [window(0, at(20), at(21), { expected_value: null })],
    });

    expect(stateOf(entry, at(22))).toBe('missed');
  });

  it('treats a habit with no windows as not applying today', () => {
    expect(stateOf(habit({ windows: [] }), at(16))).toBe('none');
  });
});

describe('summariseDay', () => {
  const day = () =>
    summariseDay(
      {
        local_date: '2026-07-28',
        timezone: 'America/Bogota',
        habits: [
          habit({ key: 'settled', windows: [window(0, at(7), at(9), { status: 'satisfied' })] }),
          habit({ key: 'not-today', windows: [] }),
          habit({
            key: 'late',
            progress: { ...habit().progress, behind_by: 500 },
            windows: [window(0, at(7), at(11), { status: 'missed' }), window(1, at(11), at(20))],
          }),
          habit({ key: 'open' }),
        ],
      },
      at(16),
    );

  it('leads with what needs attention and ends with what is settled', () => {
    expect(day().entries.map((row) => row.entry.habit.key)).toEqual([
      'late',
      'open',
      'settled',
      'not-today',
    ]);
  });

  it('counts only the habits that apply today', () => {
    // Three apply; the weekly one that is not due today is neither a success
    // nor a failure, so it is in neither number.
    expect(day()).toMatchObject({ done: 1, applicable: 3, behind: 1 });
  });

  it('reports the soonest deadline still owed', () => {
    expect(day().nextDueAt).toBe(at(17));
  });

  it('survives having nothing to show', () => {
    expect(summariseDay(null, at(16))).toMatchObject({ done: 0, applicable: 0, nextDueAt: null });
  });
});

describe('axisReference', () => {
  const day = { habits: [habit()] } as never;

  it('leaves today alone', () => {
    expect(axisReference(day, at(15))).toBe(at(15));
  });

  it('clamps a moment months after the day it is drawing', () => {
    // §1.10. Unclamped, `dayAxis` folded `now` in and produced a ruler five
    // months wide, so every window rendered at about 0.6% of the width pinned
    // left. The person saw an empty rail and concluded nothing was recorded.
    expect(axisReference(day, at(15) + 150 * 86_400_000)).toBe(at(20));
  });

  it('clamps a moment before the day opened', () => {
    expect(axisReference(day, at(2))).toBe(at(7));
  });

  it('has nothing to clamp against on a day with no windows', () => {
    expect(axisReference({ habits: [] } as never, at(15))).toBe(at(15));
  });
});

describe('paceOf', () => {
  it('is quiet when the engine says nothing is owed', () => {
    // The marker exists to answer "what should I be at by now". When the answer
    // is "this", it must not draw anything: a signal that is always on is not a
    // signal, and it would be the fourth visual language for one fact.
    expect(paceOf(habit(), at(12))).toEqual({ behindBy: 0, since: null, unit: 'ml' });
  });

  it('takes the shortfall from the engine rather than recomputing it', () => {
    // Two answers to the one question this app exists to answer is the worst
    // defect available here — the strip would say "behind" on a day the
    // reminders call on-track.
    const entry = habit({
      progress: { ...habit().progress, behind_by: 500, done: 0 },
      windows: [window(0, at(7), at(11)), window(1, at(11), at(20))],
    });

    expect(paceOf(entry, at(12))?.behindBy).toBe(500);
  });

  it('dates the shortfall to the first deadline that went unmet', () => {
    // The strip's axis is time, so what it can draw honestly is *since when*.
    const entry = habit({
      progress: { ...habit().progress, behind_by: 1000 },
      windows: [window(0, at(7), at(9)), window(1, at(9), at(11)), window(2, at(11), at(20))],
    });

    expect(paceOf(entry, at(12))?.since).toBe(at(9));
  });

  it('ignores a window that is still open, however far into it now is', () => {
    // Being ahead of a deadline is not being behind. Prorating inside a window
    // would make the marker disagree with `behind_by` every afternoon.
    const entry = habit({
      progress: { ...habit().progress, behind_by: 0 },
      windows: [window(0, at(7), at(20))],
    });

    expect(paceOf(entry, at(19, 55))?.behindBy).toBe(0);
  });

  it('says nothing at all for a habit with no expected amounts', () => {
    // A deadline is done or it is not, and a marker there would repeat what the
    // window's own colour already says.
    const entry = habit({
      windows: [window(0, at(7), at(23), { expected_value: null })],
    });

    expect(paceOf(entry, at(12))).toBeNull();
  });

  it('does not date a shortfall to a window that was satisfied late', () => {
    const entry = habit({
      progress: { ...habit().progress, behind_by: 500 },
      windows: [
        window(0, at(7), at(9), { status: 'satisfied', filled_value: 500 }),
        window(1, at(9), at(11)),
      ],
    });

    expect(paceOf(entry, at(12))?.since).toBe(at(11));
  });
});

describe('dayAxis', () => {
  const today = (habits: TodayHabit[]) => ({
    local_date: '2026-07-28',
    timezone: 'America/Bogota',
    habits,
  });

  it('spans from the first window that opens to the last that closes', () => {
    const axis = dayAxis(
      today([
        habit({ key: 'water', windows: [window(0, at(7), at(13)), window(1, at(13), at(20))] }),
        habit({ key: 'pill', windows: [window(0, at(8), at(9))] }),
      ]),
      at(16),
    );

    expect(axis).toEqual({ from: at(7), to: at(20) });
  });

  it('is what stops a single window from becoming the whole ruler', () => {
    // The bug this exists for: a dose due 08:00–09:00, drawn against its own
    // extent, fills the strip edge to edge and says nothing about the day.
    const pillOnly = [habit({ key: 'pill', windows: [window(0, at(8), at(9))] })];
    const axis = dayAxis(today([...pillOnly, habit({ key: 'water' })]), at(16));

    const width = (axis!.to - axis!.from) / 3_600_000;
    expect(width).toBeGreaterThan(6);
  });

  it('ignores a window longer than a day, which would flatten every other one', () => {
    // A weekly quota spans seven days. On a seven-day ruler a two-hour window
    // is a pixel.
    const axis = dayAxis(
      today([
        habit({ key: 'water', windows: [window(0, at(7), at(20))] }),
        habit({ key: 'gym', windows: [window(0, at(0), at(24 * 7))] }),
      ]),
      at(16),
    );

    expect(axis).toEqual({ from: at(7), to: at(20) });
  });

  it('stretches to keep now on the ruler', () => {
    // 23:00 with everything closed at 20:00. A marker at the right edge says
    // the day is behind you; no marker looks like a rendering fault.
    const axis = dayAxis(
      today([habit({ key: 'water', windows: [window(0, at(7), at(20))] })]),
      at(23),
    );
    expect(axis).toEqual({ from: at(7), to: at(23) });
  });

  it('has nothing to draw against when no habit applies today', () => {
    expect(dayAxis(today([habit({ windows: [] })]), at(16))).toBeNull();
  });
});

describe('stripSaysSomething', () => {
  const axis = { from: at(6), to: at(24) };

  it('says nothing about a habit whose one window is the whole day', () => {
    // "Read for five minutes, some time before midnight" draws as a bar from
    // edge to edge. A chart with no variation costs a row and answers nothing.
    expect(stripSaysSomething([window(0, at(6), at(24))], axis)).toBe(false);
  });

  it('is worth drawing for a window that sits somewhere in particular', () => {
    expect(stripSaysSomething([window(0, at(8), at(9))], axis)).toBe(true);
  });

  it('is always worth drawing for more than one window', () => {
    expect(stripSaysSomething([window(0, at(6), at(15)), window(1, at(15), at(24))], axis)).toBe(
      true,
    );
  });

  it('has nothing to draw with no windows', () => {
    expect(stripSaysSomething([], axis)).toBe(false);
  });
});

describe('untilLabel', () => {
  it('reads as a distance rather than a timestamp', () => {
    expect(untilLabel(at(16, 32), at(16))).toBe('in 32 min');
    expect(untilLabel(at(19), at(16))).toBe('in 3 h');
    expect(untilLabel(at(16, 30), at(16, 15))).toBe('in 15 min');
  });

  it('says now rather than counting backwards', () => {
    expect(untilLabel(at(15), at(16))).toBe('now');
  });
});

describe('freshnessOf', () => {
  // The real failure, reproduced: the laptop slept, the phone kept Sunday's
  // answer, and by Monday evening the app was still presenting it as today.
  const sunday = {
    value: {
      local_date: '2026-08-02',
      timezone: 'America/Bogota',
      day_start: '04:00',
      habits: [],
    },
    fetchedAt: Date.parse('2026-08-03T00:17:00-05:00'),
    stale: true,
  };

  it('sees that Sunday’s answer is not Monday evening’s day', () => {
    const freshness = freshnessOf(sunday, Date.parse('2026-08-03T18:00:00-05:00'));

    expect(freshness.showing).toBe('2026-08-02');
    expect(freshness.today).toBe('2026-08-03');
    expect(freshness.outOfDate).toBe(true);
  });

  it('resolves the logical day with day_start, so 01:00 is still yesterday', () => {
    // The whole reason `day_start` is on the payload. Comparing calendar dates
    // would call this live answer stale every night between midnight and 04:00.
    const freshness = freshnessOf(
      { ...sunday, stale: false },
      Date.parse('2026-08-03T01:00:00-05:00'),
    );

    expect(freshness.today).toBe('2026-08-02');
    expect(freshness.outOfDate).toBe(false);
  });

  it('falls back to midnight when an older build cached a payload without day_start', () => {
    const { day_start: _omitted, ...withoutDayStart } = sunday.value;
    const freshness = freshnessOf(
      { ...sunday, value: withoutDayStart as typeof sunday.value },
      Date.parse('2026-08-03T01:00:00-05:00'),
    );

    // Wrong for this user, and self-correcting on the next successful fetch.
    expect(freshness.today).toBe('2026-08-03');
  });

  it('reports no day at all before the first answer', () => {
    const freshness = freshnessOf({ value: null, fetchedAt: null, stale: false }, Date.now());

    expect(freshness.showing).toBeNull();
    expect(freshness.outOfDate).toBe(false);
  });
});

describe('noticeFor', () => {
  const freshness = (over: Partial<ReturnType<typeof freshnessOf>>) => ({
    showing: '2026-08-02',
    today: '2026-08-03',
    outOfDate: false,
    cached: false,
    fetchedAt: 1_000,
    ...over,
  });

  it('warns about the wrong day ahead of merely being a copy', () => {
    expect(noticeFor(freshness({ outOfDate: true, cached: true }))).toEqual({
      kind: 'other-day',
      showing: '2026-08-02',
      today: '2026-08-03',
    });
  });

  it('warns about the wrong day even when the server answered just now', () => {
    // A live answer for another day means a clock disagreement, which is worth
    // surfacing rather than trusting.
    expect(noticeFor(freshness({ outOfDate: true, cached: false }))?.kind).toBe('other-day');
  });

  it('calls today’s numbers from disk a copy', () => {
    expect(noticeFor(freshness({ cached: true, showing: '2026-08-03' }))).toEqual({
      kind: 'copy',
      fetchedAt: 1_000,
    });
  });

  it('says nothing when the answer is live and about today', () => {
    expect(noticeFor(freshness({ showing: '2026-08-03' }))).toBeNull();
  });

  it('says nothing when nothing has ever been fetched', () => {
    expect(noticeFor(freshness({ cached: true, fetchedAt: null, showing: null }))).toBeNull();
  });
});

/**
 * What a change to a past day would be.
 *
 * The two defects being closed here were both invisible from the screen that
 * held them: the boundary was built in the *device's* zone rather than the
 * user's, and the horizon was a constant 36 for a value that is per habit and
 * editable up to fourteen days. Neither can be caught by reading the component,
 * and there is no RN component harness here — which is the reason the decision
 * moved into this file at all.
 */
describe('editabilityOf', () => {
  const madrid = { timezone: 'Europe/Madrid', dayStart: '00:00' };

  /** Some instant on the given local day in Madrid, at noon. */
  const noonIn = (date: string): number => Date.parse(`${date}T12:00:00+02:00`);

  it('calls today ordinary', () => {
    expect(editabilityOf({}, '2026-07-28', madrid, noonIn('2026-07-28'))).toBe('open');
  });

  it('calls a day that has not happened not-yet', () => {
    // Not merely un-editable: a window that has not opened cannot have been
    // filled, whoever is asserting it.
    expect(editabilityOf({}, '2026-07-29', madrid, noonIn('2026-07-28'))).toBe('not-yet');
  });

  it('keeps yesterday ordinary and calls last week a correction', () => {
    const now = noonIn('2026-07-28');
    expect(editabilityOf({}, '2026-07-27', madrid, now)).toBe('open');
    expect(editabilityOf({}, '2026-07-21', madrid, now)).toBe('correction');
  });

  it('measures the horizon from the end of the day, not its start', () => {
    // The latest instant an entry filed against the day could carry. Measuring
    // from the start would call a day a correction a full day early.
    const endOfJuly27 = Date.parse('2026-07-28T00:00:00+02:00');
    const hours = (n: number) => endOfJuly27 + n * 3_600_000;

    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', madrid, hours(35))).toBe('open');
    // Exactly on the boundary is still accepted, matching `applyEvent`'s `>`.
    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', madrid, hours(36))).toBe('open');
    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', madrid, hours(37))).toBe(
      'correction',
    );
  });

  it('reads the horizon from the habit rather than assuming 36', () => {
    // Three days back, under two habits that differ only in their own policy.
    const now = noonIn('2026-07-28');
    expect(editabilityOf({ backfill_hours: 24 * 14 }, '2026-07-25', madrid, now)).toBe('open');
    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-25', madrid, now)).toBe('correction');
  });

  it('honours a day boundary that is not midnight', () => {
    // A day that starts at 04:00 ends at 04:00 the next morning, so it stays
    // ordinary four hours longer than a midnight one.
    const late = { timezone: 'Europe/Madrid', dayStart: '04:00' };
    const now = Date.parse('2026-07-29T14:00:00+02:00');

    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', late, now)).toBe('open');
    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', madrid, now)).toBe('correction');
  });

  it('uses the profile’s zone, not whatever zone the arithmetic happens in', () => {
    // The bug this replaces: `new Date(y, m, d)` builds midnight wherever the
    // phone is. Carrying it to Tokyo moved the boundary by nine hours, which is
    // enough to flip a day either way on its own.
    // Tokyo's 27th ends at 15:00Z, Madrid's at 22:00Z — seven hours of age
    // apart, which straddles a 36-hour horizon at this instant.
    const tokyo = { timezone: 'Asia/Tokyo', dayStart: '00:00' };
    const now = Date.parse('2026-07-29T09:00:00Z');

    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', madrid, now)).toBe('open');
    expect(editabilityOf({ backfill_hours: 36 }, '2026-07-27', tokyo, now)).toBe('correction');
  });

  it('falls back to the engine’s own default when a habit carries none', () => {
    const now = noonIn('2026-07-28');
    expect(editabilityOf({}, '2026-07-26', madrid, now)).toBe(
      editabilityOf({ backfill_hours: 36 }, '2026-07-26', madrid, now),
    );
  });
});

/**
 * How many times the day says the same thing.
 *
 * Seen on a real screen rather than reasoned about: seven cards each carrying
 * "past its backfill window" is a wall nobody reads, and a wall nobody reads
 * cannot warn anybody. The decision is still per habit — the horizon is a
 * property of the habit — but saying it is not.
 */
describe('noticeShape', () => {
  it('says it once when every habit agrees', () => {
    expect(noticeShape(['correction', 'correction', 'correction'])).toEqual({
      perCard: false,
      shared: 'correction',
    });
  });

  it('falls back to per card the moment one differs', () => {
    // Which is the case the per-card decision exists for: `backfill_hours` is
    // editable up to fourteen days, so two habits can genuinely disagree about
    // the same day.
    expect(noticeShape(['open', 'correction'])).toEqual({ perCard: true, shared: null });
  });

  it('has nothing to say about a day with no habits on it', () => {
    expect(noticeShape([])).toEqual({ perCard: true, shared: null });
  });
});

describe('fillOf', () => {
  const withProgress = (over: Record<string, unknown>, type?: string) =>
    fillOf({
      ...habit(),
      habit: { key: 'k', name: 'k', ...(type === undefined ? {} : { type }) },
      progress: { ...habit().progress, ...over },
    } as never);

  it('shows a quantity as the fraction of it that is done', () => {
    // The number the card is already saying out loud: "800 ml of 2 L".
    expect(withProgress({ done: 800, target: 2000 })).toBeCloseTo(0.4);
  });

  it('shows a weekly quota as sessions done of sessions wanted', () => {
    // Its one window is not satisfied until the third session, so counting
    // windows would draw two thirds of a week's work as nothing.
    expect(
      withProgress({ done: 2, target: 3, windows_satisfied: 0, windows_total: 1 }),
    ).toBeCloseTo(2 / 3);
  });

  it('refuses to fill a ceiling as it is approached', () => {
    // The reason `type` is on the summary at all. Two of three permitted coffees
    // is not two thirds of an achievement, and a bar filling toward the limit
    // would draw the worst version of the day as the most complete one.
    expect(
      withProgress({ done: 2, target: 3, windows_satisfied: 0, windows_total: 1 }, 'limit'),
    ).toBe(0);
  });

  it('falls back to windows for a habit with no quantity', () => {
    expect(withProgress({ done: 0, target: null, windows_satisfied: 1, windows_total: 2 })).toBe(
      0.5,
    );
  });

  it('falls back to windows for a payload from a build that predates the type', () => {
    // `type` is optional so an older cached answer still parses, and its absence
    // has to read as "count windows" rather than as an error.
    expect(withProgress({ done: 0, target: null, windows_satisfied: 1, windows_total: 1 })).toBe(1);
  });

  it('never leaves the bar, however the numbers arrive', () => {
    expect(withProgress({ done: 3000, target: 2000 })).toBe(1);
    expect(withProgress({ done: -5, target: 2000 })).toBe(0);
    expect(withProgress({ done: 1, target: 0, windows_satisfied: 0, windows_total: 0 })).toBe(0);
  });
});

describe('logStepOf', () => {
  it('offers what the current window still wants, not the habit step', () => {
    // 2 L in steps of 800 is 800, 800, 400. The last window is the one nobody
    // notices until the number recorded is wrong.
    const last = habit({
      windows: [
        window(0, at(7), at(11), { status: 'satisfied', expected_value: 800, filled_value: 800 }),
        window(1, at(11), at(16), { status: 'satisfied', expected_value: 800, filled_value: 800 }),
        window(2, at(16), at(20), { expected_value: 400, filled_value: 0 }),
      ],
    });

    expect(logStepOf(last)).toBe(400);
  });

  it('offers only the remainder of a window already part filled', () => {
    const part = habit({
      windows: [window(0, at(7), at(20), { expected_value: 800, filled_value: 300 })],
    });

    expect(logStepOf(part)).toBe(500);
  });

  it('does not offer a number for a habit that has no quantity', () => {
    const deadline = habit({
      windows: [window(0, at(7), at(20), { expected_value: null })],
    });

    expect(logStepOf(deadline)).toBeNull();
  });

  it('does not offer a number when nothing is owed', () => {
    const over = habit({
      windows: [window(0, at(7), at(20), { expected_value: 800, filled_value: 900 })],
    });

    expect(logStepOf(over)).toBeNull();
  });

  it('does not leave a floating-point tail in something bound for a health record', () => {
    const awkward = habit({
      windows: [window(0, at(7), at(20), { expected_value: 0.3, filled_value: 0.1 })],
    });

    expect(logStepOf(awkward)).toBe(0.2);
  });
});

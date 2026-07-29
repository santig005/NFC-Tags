import { describe, it, expect } from 'vitest';
import { summariseWeek } from './summary.js';
import type { PeriodTotals } from './summary.js';
import { caffeine, gym, hydration } from './__fixtures__/habits.js';

const totals = (achieved: number, opportunities = 7, events = achieved): PeriodTotals => ({
  opportunities,
  achieved,
  events,
});

const week = (current: PeriodTotals, previous: PeriodTotals | null = null) =>
  summariseWeek({ habit: hydration, current, previous });

describe('trend', () => {
  it('calls a first week new, with nothing to compare against', () => {
    const summary = week(totals(5));

    expect(summary.trend).toBe('new');
    expect(summary.delta).toBeNull();
    expect(summary.previous_rate).toBeNull();
    expect(summary.message).toBe('5 of 7 days in its first week.');
  });

  it('treats a week with no history behind it as new', () => {
    // A habit created mid-week has a previous week of zero opportunities, which
    // is not the same as a previous week it failed.
    expect(week(totals(3), totals(0, 0, 0)).trend).toBe('new');
  });

  it('reports a real gain', () => {
    const summary = week(totals(6), totals(3));

    expect(summary.trend).toBe('improved');
    expect(summary.delta).toBeCloseTo(0.4286, 3);
    expect(summary.message).toBe('6 of 7 days, up from 3.');
  });

  it('reports a real loss', () => {
    const summary = week(totals(2), totals(6));

    expect(summary.trend).toBe('slipped');
    expect(summary.message).toBe('2 of 7 days, down from 6.');
  });

  it('does not call a single day of wobble a direction', () => {
    // One day in seven is 0.14 and would clear the threshold; the point is that
    // half a day either way must not, or the summary cries wolf every week.
    expect(week(totals(5), totals(5)).trend).toBe('held');
    expect(week(totals(7), totals(7)).message).toBe('7 of 7 days — every one, same as last week.');
  });

  it('names the silence when a habit stops being logged', () => {
    const summary = week(totals(0, 7, 0), totals(5));

    expect(summary.trend).toBe('dormant');
    expect(summary.message).toBe('Nothing logged this week — 5 the week before.');
  });

  it('does not call a perfect week dormant just because nothing was logged', () => {
    // A ceiling habit succeeds by producing no events at all: no coffee logged
    // because none was drunk. Its windows close satisfied, so the rate is 1.
    const summary = summariseWeek({
      habit: caffeine,
      current: totals(7, 7, 0),
      previous: totals(7, 7, 2),
    });

    expect(summary.trend).not.toBe('dormant');
    expect(summary.attention).toBe('none');
  });
});

describe('attention', () => {
  it('puts silence above a wobble', () => {
    expect(week(totals(0, 7, 0), totals(5)).attention).toBe('urgent');
    expect(week(totals(2), totals(6)).attention).toBe('watch');
  });

  it('flags a habit that is chronically weak without getting worse', () => {
    // Two of seven, twice running, is not a slip — it is a goal set wrong, and
    // it deserves to be seen even though nothing changed.
    const summary = week(totals(2), totals(2));

    expect(summary.trend).toBe('held');
    expect(summary.attention).toBe('watch');
  });

  it('stays quiet about a habit that is going fine', () => {
    expect(week(totals(6), totals(6)).attention).toBe('none');
    expect(week(totals(6), totals(3)).attention).toBe('none');
  });

  it('does not scold a first week for being weak', () => {
    expect(week(totals(2)).attention).toBe('none');
  });
});

describe('rates', () => {
  it('reports a rate that is comparable across habits', () => {
    // A weekend habit that kept both of its days is at 1, the same as a daily
    // habit that kept all seven. Anything else would make the two incomparable.
    expect(week(totals(2, 2)).rate).toBe(1);
    expect(week(totals(7, 7)).rate).toBe(1);
  });

  it('never exceeds one when more was done than was owed', () => {
    expect(week(totals(9, 7)).rate).toBe(1);
  });

  it('reports a week the habit never applied to as not applicable', () => {
    const summary = week(totals(0, 0, 0));

    expect(summary.rate).toBe(0);
    expect(summary.message).toBe('Did not apply this week.');
  });
});

describe('quota habits', () => {
  it('counts sessions rather than days', () => {
    const summary = summariseWeek({
      habit: gym,
      current: { opportunities: 3, achieved: 3, events: 3 },
      previous: { opportunities: 3, achieved: 3, events: 3 },
    });

    // "1 of 1 period" would be true and useless. Sessions are what the person
    // actually did, and what they can act on.
    expect(summary.message).toBe('3 of 3 sessions — every one, same as last week.');
    expect(summary.rate).toBe(1);
  });

  it('reads one extra session a week as the gain it is', () => {
    // A third of a weekly target is a big move; the threshold that keeps a
    // daily habit from crying wolf must not mute this.
    const summary = summariseWeek({
      habit: gym,
      current: { opportunities: 3, achieved: 3, events: 3 },
      previous: { opportunities: 3, achieved: 2, events: 2 },
    });

    expect(summary.trend).toBe('improved');
    expect(summary.message).toBe('3 of 3 sessions, up from 2.');
  });

  it('reports a missed session as the drop it is', () => {
    const summary = summariseWeek({
      habit: gym,
      current: { opportunities: 3, achieved: 1, events: 1 },
      previous: { opportunities: 3, achieved: 3, events: 3 },
    });

    expect(summary.trend).toBe('slipped');
    expect(summary.message).toBe('1 of 3 sessions, down from 3.');
  });

  it('uses the singular for a target of one', () => {
    const summary = summariseWeek({
      habit: gym,
      current: { opportunities: 1, achieved: 0, events: 0 },
      previous: { opportunities: 1, achieved: 1, events: 1 },
    });

    expect(summary.message).toBe('Nothing logged this week — 1 the week before.');
  });
});

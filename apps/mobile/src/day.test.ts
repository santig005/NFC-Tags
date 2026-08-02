import { describe, it, expect } from 'vitest';
import type { TodayHabit, TodayWindow } from '@nfc-tags/schemas';
import { stateOf, summariseDay, untilLabel } from './day';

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

import { describe, it, expect } from 'vitest';
import {
  addDays,
  daysBetween,
  localDateAt,
  minutesOfDay,
  parseLocalTime,
  resolveLocalDate,
  toInstant,
  weekdayOf,
  HOUR_MS,
} from './time.js';
import { TZ_NO_DST, TZ_WITH_DST } from './__fixtures__/habits.js';

describe('toInstant', () => {
  it('resolves a wall clock in a fixed-offset zone', () => {
    // Bogota is UTC-5 year round.
    expect(toInstant('2026-07-28', '07:00', TZ_NO_DST)).toBe(Date.UTC(2026, 6, 28, 12, 0));
  });

  it('accepts 24:00 as the end of the day', () => {
    expect(toInstant('2026-07-28', '24:00', TZ_NO_DST)).toBe(
      toInstant('2026-07-29', '00:00', TZ_NO_DST),
    );
  });

  it('rejects malformed input', () => {
    expect(() => toInstant('28-07-2026', '07:00', TZ_NO_DST)).toThrow();
    expect(() => parseLocalTime('7:0')).toThrow();
    expect(() => parseLocalTime('25:00')).toThrow();
    expect(() => parseLocalTime('24:30')).toThrow();
  });
});

describe('daylight saving transitions', () => {
  // 2026-03-08 is the second Sunday of March: clocks jump 02:00 -> 03:00.
  const SPRING_FORWARD = '2026-03-08';
  // 2026-11-01 is the first Sunday of November: clocks fall 02:00 -> 01:00.
  const FALL_BACK = '2026-11-01';

  it('spring-forward days are 23 hours long', () => {
    const start = toInstant(SPRING_FORWARD, '00:00', TZ_WITH_DST);
    const end = toInstant('2026-03-09', '00:00', TZ_WITH_DST);
    expect(end - start).toBe(23 * HOUR_MS);
  });

  it('fall-back days are 25 hours long', () => {
    const start = toInstant(FALL_BACK, '00:00', TZ_WITH_DST);
    const end = toInstant('2026-11-02', '00:00', TZ_WITH_DST);
    expect(end - start).toBe(25 * HOUR_MS);
  });

  it('shifts a nonexistent local time forward past the gap', () => {
    // 02:30 never happens on a spring-forward day.
    const instant = toInstant(SPRING_FORWARD, '02:30', TZ_WITH_DST);
    expect(localTimeAt(instant, TZ_WITH_DST)).toBe('03:30');
  });

  it('resolves an ambiguous local time to its first occurrence', () => {
    // 01:30 happens twice; the first is still on daylight time (UTC-4).
    const instant = toInstant(FALL_BACK, '01:30', TZ_WITH_DST);
    expect(instant).toBe(Date.UTC(2026, 10, 1, 5, 30));
    expect(localTimeAt(instant, TZ_WITH_DST)).toBe('01:30');
  });

  it('keeps a window spanning the transition anchored to wall-clock times', () => {
    const opens = toInstant(SPRING_FORWARD, '01:00', TZ_WITH_DST);
    const closes = toInstant(SPRING_FORWARD, '05:00', TZ_WITH_DST);
    // Four wall-clock hours, but only three real hours elapse.
    expect(closes - opens).toBe(3 * HOUR_MS);
  });
});

describe('localDateAt / resolveLocalDate', () => {
  it('reports the calendar date visible in the zone', () => {
    // 02:00 UTC is still the previous evening in Bogota.
    expect(localDateAt(Date.UTC(2026, 6, 28, 2, 0), TZ_NO_DST)).toBe('2026-07-27');
  });

  it('keeps after-midnight activity on the previous logical day', () => {
    const lateNight = toInstant('2026-07-29', '01:30', TZ_NO_DST);
    expect(localDateAt(lateNight, TZ_NO_DST)).toBe('2026-07-29');
    expect(resolveLocalDate(lateNight, TZ_NO_DST, '04:00')).toBe('2026-07-28');
  });

  it('starts the new logical day at day_start', () => {
    const morning = toInstant('2026-07-29', '04:00', TZ_NO_DST);
    expect(resolveLocalDate(morning, TZ_NO_DST, '04:00')).toBe('2026-07-29');
  });
});

describe('calendar helpers', () => {
  it('adds days across month and year boundaries', () => {
    expect(addDays('2026-07-31', 1)).toBe('2026-08-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
  });

  it('counts whole days between dates', () => {
    expect(daysBetween('2026-07-21', '2026-07-28')).toBe(7);
    expect(daysBetween('2026-07-28', '2026-07-21')).toBe(-7);
  });

  it('reports ISO weekdays', () => {
    expect(weekdayOf('2026-07-27')).toBe(1); // Monday
    expect(weekdayOf('2026-07-26')).toBe(7); // Sunday
  });

  it('orders times without a date', () => {
    expect(minutesOfDay('09:36')).toBe(576);
    expect(minutesOfDay('24:00')).toBe(1440);
  });
});

function localTimeAt(instant: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(instant));
}

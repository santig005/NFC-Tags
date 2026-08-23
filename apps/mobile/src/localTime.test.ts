/**
 * Times as strings, which is what a stored habit actually holds.
 *
 * The cases worth pinning are the ones that produced the defect: a schema that
 * accepts `8:00`, an end-of-day that is spelled `24:00` and is not hour 24, and
 * a list whose order used to decide which reminder survived a cap.
 */

import { describe, expect, it } from 'vitest';
import {
  formatLocalTime,
  formatTimeList,
  normaliseLocalTime,
  parseLocalTime,
  parseTimeList,
} from './localTime';

describe('reading a time', () => {
  it('accepts both spellings of the same hour', () => {
    expect(parseLocalTime('8:00')).toBe(480);
    expect(parseLocalTime('08:00')).toBe(480);
  });

  it('accepts end of day, which the schema allows and a clock does not', () => {
    expect(parseLocalTime('24:00')).toBe(24 * 60);
    expect(parseLocalTime('24:01')).toBeNull();
    expect(parseLocalTime('25:00')).toBeNull();
  });

  it('refuses what is not a time', () => {
    expect(parseLocalTime('2500')).toBeNull();
    expect(parseLocalTime('')).toBeNull();
    expect(parseLocalTime('12:60')).toBeNull();
    expect(parseLocalTime('noon')).toBeNull();
  });

  it('ignores space around it, since a list is split on commas', () => {
    expect(parseLocalTime('  21:30 ')).toBe(21 * 60 + 30);
  });
});

describe('writing a time', () => {
  it('always pads, which is the whole point', () => {
    expect(formatLocalTime(480)).toBe('08:00');
    expect(formatLocalTime(5 * 60 + 30)).toBe('05:30');
    expect(formatLocalTime(23 * 60 + 59)).toBe('23:59');
  });

  it('stays inside a day', () => {
    expect(formatLocalTime(-10)).toBe('00:00');
    expect(formatLocalTime(99 * 60)).toBe('24:00');
  });

  it('repairs a stored value on the way past', () => {
    expect(normaliseLocalTime('8:00')).toBe('08:00');
  });

  it('leaves alone what it cannot read, so it can be seen and fixed', () => {
    // A placeholder would hide the value the schema is about to reject.
    expect(normaliseLocalTime('half past')).toBe('half past');
  });
});

describe('a list of times', () => {
  it('sorts, because a cap is applied to the front of one', () => {
    expect(parseTimeList('20:00, 8:00, 12:30')).toEqual(['08:00', '12:30', '20:00']);
  });

  it('collapses duplicates, including ones spelled differently', () => {
    expect(parseTimeList('8:00, 08:00')).toEqual(['08:00']);
  });

  it('drops empty entries rather than turning them into times', () => {
    expect(parseTimeList('08:00,,  ,20:00')).toEqual(['08:00', '20:00']);
    expect(parseTimeList('')).toEqual([]);
  });

  it('puts what it cannot read last, where somebody will see it', () => {
    expect(parseTimeList('later, 08:00')).toEqual(['08:00', 'later']);
  });

  it('round-trips through the string a habit stores', () => {
    expect(parseTimeList(formatTimeList(['05:30', '21:00']))).toEqual(['05:30', '21:00']);
  });
});

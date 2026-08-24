/**
 * The rules a habit form enforces, away from the widgets that show them.
 *
 * There is no RN component harness here, so anything left in a `.tsx` is
 * unchecked. These are the rules worth checking: which fields a type has,
 * whether an edit has to ask about dates, and what a draft must look like before
 * it can be saved.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';
import { habitDefinitionSchema } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import type { HabitDraft } from './habitForm';
import {
  EDITED_FIELDS,
  fieldsFor,
  keyFrom,
  offsetChoices,
  offsetLabel,
  toDefinition,
  toDraft,
  touchesPlan,
} from './habitForm';

const draft = (over: Partial<HabitDraft> = {}): HabitDraft => ({
  key: 'water',
  name: 'Water',
  icon: '',
  type: 'count',
  unit: 'ml',
  targetValue: '2500',
  stepValue: '500',
  opensAt: '07:00',
  dueAt: '20:00',
  times: '',
  everyDays: '',
  targetCount: '',
  daysOfWeek: [],
  active: true,
  remindersOn: false,
  reminderMode: 'at',
  reminderTimes: [],
  reminderOffsets: [0],
  reminderMaxPerDay: '',
  healthRecord: 'none',
  carried: {},
  ...over,
});

const built = (over: Partial<HabitDraft> = {}): HabitDefinition => {
  const result = toDefinition(draft(over));
  if (!result.ok) throw new Error(`unexpected problems: ${result.problems.join(' | ')}`);
  return result.definition;
};

describe('what a type asks for', () => {
  it('hides the fields a type has no use for', () => {
    // Hidden rather than disabled: a greyed-out "target" on a deadline habit is
    // a question the form is asking and answering at the same time.
    expect(fieldsFor('deadline').target).toBe(false);
    expect(fieldsFor('periodic').daysOfWeek).toBe(false);
    expect(fieldsFor('count').interval).toBe(false);
    expect(fieldsFor('quota').interval).toBe(true);
  });
});

describe('turning a form into a habit', () => {
  it('builds a count habit from the obvious fields', () => {
    const definition = built();
    expect(definition.target_value).toBe(2500);
    expect(definition.schedule).toEqual({
      kind: 'distributed',
      start: '07:00',
      end: '20:00',
      carry_over: true,
    });
  });

  it('lets a ceiling be zero, which is the point of the type', () => {
    // "No coffee after four", "no cigarettes". Quitting something entirely is
    // the most common ceiling anyone sets, and a positive-only field would make
    // it inexpressible.
    const definition = built({ type: 'limit', targetValue: '0', stepValue: '1' });
    expect(definition.schedule).toMatchObject({ kind: 'limit', max_value: 0 });
  });

  it('refuses a negative one anyway', () => {
    const result = toDefinition(draft({ type: 'limit', targetValue: '-1', stepValue: '1' }));
    expect(result.ok).toBe(false);
  });

  it('reports every problem at once rather than the first', () => {
    // A form that surfaces one error, gets it fixed, then surfaces the next is a
    // form somebody fills in three times.
    const result = toDefinition(draft({ name: '  ', targetValue: 'lots' }));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.problems.length).toBeGreaterThan(1);
  });

  it('leans on the shared schema for the cross-field rules', () => {
    // A distributed target needs a step to divide by, and a step with no target
    // is meaningless. Both are the schema's rules — two implementations of "is
    // this habit coherent" is one too many, so neither is restated here.
    expect(toDefinition(draft({ stepValue: '' })).ok).toBe(false);
    expect(toDefinition(draft({ targetValue: '' })).ok).toBe(false);
    // And a schedule that cannot span any time at all.
    expect(toDefinition(draft({ opensAt: '07:00', dueAt: '07:00' })).ok).toBe(false);
  });

  it('round-trips through the draft it came from', () => {
    const definition = built({ type: 'quota', targetCount: '3', targetValue: '', stepValue: '1' });
    const again = toDefinition({ ...toDraft(definition), key: definition.key });

    expect(again.ok).toBe(true);
    if (!again.ok) throw new Error('unreachable');
    expect(again.definition.schedule).toEqual(definition.schedule);
  });
});

describe('whether an edit has to ask about dates', () => {
  it('says no to a rename, which applies retroactively', () => {
    // Being asked "from when?" for a typo fix teaches people to ignore the
    // question when it matters.
    const before = built();
    const after = built({ name: 'Agua', icon: '💧' });

    expect(touchesPlan(before, after)).toBe(false);
  });

  it('says yes to a target, which is a statement about days', () => {
    expect(touchesPlan(built(), built({ targetValue: '3000' }))).toBe(true);
  });

  it('says yes to the unit, which looks like presentation and is not', () => {
    // 2500 stored under `ml` and read back under `L` renders as "2500 L".
    expect(touchesPlan(built(), built({ unit: 'L' }))).toBe(true);
  });

  it('says yes to the days it runs on', () => {
    expect(touchesPlan(built(), built({ daysOfWeek: [1, 3, 5] }))).toBe(true);
  });
});

describe('the key a new habit gets', () => {
  it('comes from the name, once', () => {
    expect(keyFrom('Leer cinco minutos')).toBe('leer-cinco-minutos');
  });

  it('strips accents rather than dropping the letters', () => {
    expect(keyFrom('Organizar un espacio · café')).toBe('organizar-un-espacio-cafe');
  });

  it('gives a second habit of the same name its own key', () => {
    // A refusal here would be the app telling somebody they may not have two
    // habits called Reading, which is not its business.
    expect(keyFrom('Reading', ['reading'])).toBe('reading-2');
    expect(keyFrom('Reading', ['reading', 'reading-2'])).toBe('reading-3');
  });

  it('always produces something a slug schema accepts', () => {
    expect(keyFrom('🙂 !!! ')).toBe('habit');
  });
});

describe('what an edit must not destroy', () => {
  /**
   * Every field the schema has, set to something that is not its default.
   *
   * Deliberately exhaustive, and one of the tests below is what keeps it that
   * way. The form shows ten of these fourteen fields; the other four are only
   * ever carried, so nothing but a round trip can prove they survive a save.
   */
  const full: HabitDefinition = habitDefinitionSchema.parse({
    key: 'water',
    name: 'Water',
    icon: 'W',
    color: '#4F9DDE',
    type: 'count',
    unit: 'ml',
    target_value: 2000,
    step_value: 800,
    schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
    reminders: { offsets_minutes: [15], max_per_window: 1, max_per_day: 4 },
    dedupe_seconds: 30,
    backfill_hours: 12,
    days_of_week: [1, 2, 3, 4, 5, 6, 7],
    active: true,
    health_record: 'hydration',
  });

  const rebuild = (over: Partial<HabitDraft> = {}): HabitDefinition => {
    const result = toDefinition({ ...toDraft(full), ...over });
    if (!result.ok) throw new Error(`unexpected problems: ${result.problems.join(' | ')}`);
    return result.definition;
  };

  it('gives back exactly what it was handed', () => {
    expect(rebuild()).toEqual(full);
  });

  it('keeps the reminders when the goal moves', () => {
    // The defect this test exists for, in the shape it actually happened: a
    // thermos got bigger, the habit was saved from the app, and the nudges that
    // were the point of the habit stopped without a word.
    expect(rebuild({ targetValue: '3000' }).reminders).toEqual(full.reminders);
  });

  it('measures every field the schema has', () => {
    // What makes the round trip above complete rather than a spot check. A
    // field added to the schema fails here until `full` sets it - and then the
    // round trip decides whether an edit destroys it.
    const shape = Object.keys(habitDefinitionSchema.shape);
    expect(shape.filter((field) => !(field in full))).toEqual([]);
  });

  it('carries nothing the widgets own', () => {
    // The other half: a carried copy of an edited field would shadow the edit,
    // since `toDefinition` spreads what is carried first.
    const owned: readonly string[] = EDITED_FIELDS;
    const carried = Object.keys(toDraft(full).carried);
    expect(carried.filter((field) => owned.includes(field))).toEqual([]);
  });
});

describe('reminders, which the form can now set', () => {
  const config = (over: Partial<HabitDraft> = {}) => {
    const result = toDefinition(draft({ remindersOn: true, ...over }));
    if (!result.ok) throw new Error(`unexpected problems: ${result.problems.join(' | ')}`);
    return result.definition.reminders;
  };

  it('writes wall-clock times sorted and padded', () => {
    expect(config({ reminderMode: 'at', reminderTimes: ['20:00', '8:00'] })?.at).toEqual([
      '08:00',
      '20:00',
    ]);
  });

  it('drops the times when offsets are chosen, since at wins over them', () => {
    // Both present would be a config whose second half is dead, and the dead
    // half is the one the person just chose.
    const built = config({
      reminderMode: 'offsets',
      reminderOffsets: [15],
      carried: { reminders: { offsets_minutes: [0], at: ['20:00'] } },
    });
    expect(built?.at).toBeUndefined();
    expect(built?.offsets_minutes).toEqual([15]);
  });

  it('keeps the settings it has no widget for', () => {
    // `max_per_window` and `escalate` are configurable in the schema, in the
    // seed, and nowhere on this screen. Editing the times must not be how
    // somebody discovers that.
    const built = config({
      reminderMode: 'at',
      reminderTimes: ['21:00'],
      carried: { reminders: { offsets_minutes: [0], max_per_window: 2, escalate: true } },
    });
    expect(built?.max_per_window).toBe(2);
    expect(built?.escalate).toBe(true);
  });

  it('removes the whole config when switched off', () => {
    const result = toDefinition(
      draft({ remindersOn: false, carried: { reminders: { offsets_minutes: [15] } } }),
    );
    if (!result.ok) throw new Error('unexpected problems');
    expect(result.definition.reminders).toBeUndefined();
  });

  it('treats a blank cap as no cap rather than as zero', () => {
    expect(config({ reminderMode: 'at', reminderTimes: ['20:00'] })?.max_per_day).toBeUndefined();
    expect(
      config({ reminderMode: 'at', reminderTimes: ['20:00'], reminderMaxPerDay: '0' })?.max_per_day,
    ).toBe(0);
  });

  it('refuses to be on with nothing to fire', () => {
    const result = toDefinition(
      draft({ remindersOn: true, reminderMode: 'at', reminderTimes: [] }),
    );
    expect(result.ok).toBe(false);
  });
});

describe('offsets a form has no chip for', () => {
  it('shows what is configured beside what is offered', () => {
    // `offsets_minutes: [0, 20, 45]` is valid, is what a seeded medication habit
    // carries, and has no chip. Unless the widget grows one, the screen shows
    // the habit as having no offsets and the next save agrees with the screen.
    expect(offsetChoices([0, 20, 45])).toEqual([-60, -30, -15, 0, 15, 20, 30, 45]);
  });

  it('offers the standard set when nothing unusual is configured', () => {
    expect(offsetChoices([15])).toEqual([-60, -30, -15, 0, 15, 30]);
  });

  it('names an offset the way it is read out loud', () => {
    expect(offsetLabel(0)).toBe('When due');
    expect(offsetLabel(20)).toBe('20 m after');
    expect(offsetLabel(-30)).toBe('30 m before');
    expect(offsetLabel(-60)).toBe('1 h before');
    expect(offsetLabel(90)).toBe('1 h 30 m after');
  });
});

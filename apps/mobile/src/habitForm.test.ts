/**
 * The rules a habit form enforces, away from the widgets that show them.
 *
 * There is no RN component harness here, so anything left in a `.tsx` is
 * unchecked. These are the rules worth checking: which fields a type has,
 * whether an edit has to ask about dates, and what a draft must look like before
 * it can be saved.
 */

import { describe, expect, it } from 'vitest';
import {
  fieldsFor,
  keyFrom,
  toDefinition,
  toDraft,
  touchesPlan,
} from './habitForm';
import type { HabitDraft } from './habitForm';
import type { HabitDefinition } from '@nfc-tags/schemas';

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

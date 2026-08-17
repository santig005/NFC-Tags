/**
 * What a habit form asks for, and what it refuses.
 *
 * The screen owns the widgets; this owns the decisions. There is no RN component
 * test harness in this repo — every mobile test is logic-only — so a rule that
 * lives in a `.tsx` is a rule nothing can check, and the rules here are the ones
 * that matter: which fields a type even has, whether an edit needs to ask about
 * dates, and what a draft has to look like before it can be saved.
 */

import type { HabitDefinition, HabitPlan } from '@nfc-tags/schemas';
import { habitDefinitionSchema } from '@nfc-tags/schemas';

export type HabitType = HabitDefinition['type'];

/**
 * The type decides which fields exist, so it is asked first and it is the only
 * choice on the screen that cannot be taken back.
 *
 * Not an arbitrary restriction: a habit's type fixes the shape of its schedule,
 * and changing it would move every window it has ever produced to a different
 * date key, orphaning the history. The server refuses it and says so; the form
 * should say so before rather than after.
 */
export const HABIT_TYPES: { type: HabitType; label: string; hint: string }[] = [
  { type: 'count', label: 'Count', hint: 'A total spread across the day — water, steps.' },
  { type: 'deadline', label: 'Deadline', hint: 'One thing, some time before an hour.' },
  { type: 'fixed_times', label: 'Fixed times', hint: 'At particular hours — medication.' },
  { type: 'limit', label: 'Limit', hint: 'A ceiling rather than a goal — no coffee after 16:00.' },
  { type: 'periodic', label: 'Every N days', hint: 'Bedsheets, watering a plant.' },
  { type: 'quota', label: 'A few times a week', hint: 'Gym three times, any days.' },
];

/** Which inputs a type actually uses. Everything else is hidden, not disabled. */
export interface FieldSet {
  unit: boolean;
  target: boolean;
  step: boolean;
  /** The window the day's activity is spread across, or the deadline itself. */
  hours: boolean;
  daysOfWeek: boolean;
  /** `every_days` for periodic, `target_count` for quota. */
  interval: boolean;
}

export function fieldsFor(type: HabitType): FieldSet {
  switch (type) {
    case 'count':
      return {
        unit: true,
        target: true,
        step: true,
        hours: true,
        daysOfWeek: true,
        interval: false,
      };
    case 'limit':
      return {
        unit: true,
        target: true,
        step: true,
        hours: true,
        daysOfWeek: true,
        interval: false,
      };
    case 'deadline':
      return {
        unit: false,
        target: false,
        step: false,
        hours: true,
        daysOfWeek: true,
        interval: false,
      };
    case 'fixed_times':
      return {
        unit: true,
        target: false,
        step: true,
        hours: false,
        daysOfWeek: true,
        interval: false,
      };
    case 'periodic':
      return {
        unit: true,
        target: false,
        step: true,
        hours: false,
        daysOfWeek: false,
        interval: true,
      };
    case 'quota':
      return {
        unit: true,
        target: false,
        step: true,
        hours: false,
        daysOfWeek: true,
        interval: true,
      };
  }
}

/**
 * Whether an edit changes what the habit *asks for*.
 *
 * This is what decides whether the form asks about dates at all. Editing a name
 * must not prompt for an `effective_from` — a rename applies retroactively,
 * because it is the same habit — and being asked "from when?" for a typo fix
 * teaches people to ignore the question when it matters.
 */
export function touchesPlan(before: HabitDefinition, after: HabitDefinition): boolean {
  return (
    JSON.stringify(before.schedule) !== JSON.stringify(after.schedule) ||
    (before.unit ?? null) !== (after.unit ?? null) ||
    (before.target_value ?? null) !== (after.target_value ?? null) ||
    (before.step_value ?? null) !== (after.step_value ?? null) ||
    JSON.stringify(before.days_of_week ?? null) !== JSON.stringify(after.days_of_week ?? null)
  );
}

/**
 * A key from a name, for a habit somebody is creating.
 *
 * The key is what an event refers to and what a sticker resolves to, so it is
 * derived once and never again: renaming "Agua" to "Water" must not change what
 * the tag on the fridge points at.
 */
export function keyFrom(name: string, taken: readonly string[] = []): string {
  const base =
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'habit';

  if (!taken.includes(base)) return base;

  // A suffix rather than a refusal: somebody naming a second habit "Reading"
  // wants a second habit, not an error message about slugs.
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export interface HabitDraft {
  key: string;
  name: string;
  icon: string;
  type: HabitType;
  unit: string;
  targetValue: string;
  stepValue: string;
  /** `HH:MM`. Meaning depends on the type: the span, or the deadline. */
  opensAt: string;
  dueAt: string;
  /** Comma-separated `HH:MM` for `fixed_times`. */
  times: string;
  everyDays: string;
  targetCount: string;
  daysOfWeek: number[];
  active: boolean;
}

export type DraftResult =
  | { ok: true; definition: HabitDefinition }
  /** Every problem at once, so a form can mark all of them rather than the first. */
  | { ok: false; problems: string[] };

/**
 * Turns a form's strings into a definition, or says why it cannot.
 *
 * Validated by `habitDefinitionSchema` rather than by hand, so the cross-field
 * rules — a type and schedule that disagree, a divisible goal with nothing to
 * divide by — are enforced by the same code the server and the seed enforce
 * them with. Two implementations of "is this habit coherent" is one too many.
 */
export function toDefinition(draft: HabitDraft): DraftResult {
  const problems: string[] = [];
  if (draft.name.trim() === '') problems.push('Give it a name.');

  const number = (raw: string, label: string, allowZero = false): number | undefined => {
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
      problems.push(
        allowZero
          ? `${label} has to be a number, and not a negative one.`
          : `${label} has to be a number greater than zero.`,
      );
      return undefined;
    }
    return parsed;
  };

  // Zero is allowed on a ceiling and is the point of the type: "no coffee after
  // four", "no cigarettes". Quitting something entirely is the most common
  // ceiling anyone sets, and a positive-only field would make it inexpressible.
  const ceiling = draft.type === 'limit' ? number(draft.targetValue, 'The limit', true) : undefined;
  const target = draft.type === 'limit' ? undefined : number(draft.targetValue, 'The target');
  const step = number(draft.stepValue, 'The step');
  const every = number(draft.everyDays, 'The interval');
  const count = number(draft.targetCount, 'The number of times');

  const candidate = {
    key: draft.key,
    name: draft.name.trim(),
    ...(draft.icon.trim() === '' ? {} : { icon: draft.icon.trim() }),
    type: draft.type,
    ...(draft.unit.trim() === '' ? {} : { unit: draft.unit.trim() }),
    ...(target === undefined ? {} : { target_value: target }),
    ...(step === undefined ? {} : { step_value: step }),
    schedule: scheduleFor(draft, { every, count, ceiling }),
    ...(draft.daysOfWeek.length > 0 ? { days_of_week: draft.daysOfWeek } : {}),
    active: draft.active,
  };

  const parsed = habitDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(issue.message);
  }

  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, definition: parsed.data as HabitDefinition };
}

function scheduleFor(
  draft: HabitDraft,
  numbers: { every: number | undefined; count: number | undefined; ceiling: number | undefined },
): unknown {
  switch (draft.type) {
    case 'count':
      return { kind: 'distributed', start: draft.opensAt, end: draft.dueAt, carry_over: true };
    case 'limit':
      // The ceiling lives on the schedule rather than in `target_value`, which
      // the definition requires to be positive. A limit of zero is the point.
      return { kind: 'limit', window: 'day', max_value: numbers.ceiling ?? 0 };
    case 'deadline':
      return { kind: 'deadline', opens_at: draft.opensAt, due_at: draft.dueAt };
    case 'fixed_times':
      return {
        kind: 'fixed_times',
        times: draft.times
          .split(',')
          .map((time) => time.trim())
          .filter((time) => time !== ''),
        grace_minutes: 60,
      };
    case 'periodic':
      return { kind: 'periodic', every_days: numbers.every ?? 1, preferred_time: draft.opensAt };
    case 'quota':
      return {
        kind: 'quota',
        period: 'week',
        target_count: numbers.count ?? 1,
        preferred_time: draft.opensAt,
      };
  }
}

/** A definition back into the strings a form edits. */
export function toDraft(definition: HabitDefinition): HabitDraft {
  const schedule = definition.schedule as Record<string, unknown>;
  const text = (value: unknown): string =>
    value === undefined || value === null ? '' : String(value);

  return {
    key: definition.key,
    name: definition.name,
    icon: definition.icon ?? '',
    type: definition.type,
    unit: definition.unit ?? '',
    // A ceiling reads back out of the schedule, since that is where it lives.
    targetValue: text(
      definition.target_value ?? (definition.schedule as Record<string, unknown>)['max_value'],
    ),
    stepValue: text(definition.step_value),
    opensAt:
      text(
        schedule['start'] ?? schedule['opens_at'] ?? schedule['from'] ?? schedule['preferred_time'],
      ) || '08:00',
    dueAt: text(schedule['end'] ?? schedule['due_at']) || '20:00',
    times: Array.isArray(schedule['times']) ? (schedule['times'] as string[]).join(', ') : '',
    everyDays: text(schedule['every_days']),
    targetCount: text(schedule['target_count']),
    daysOfWeek: definition.days_of_week ?? [],
    active: definition.active,
  };
}

/** The plan a definition would be versioned as. Mirrors `toHabitPlan`. */
export type { HabitPlan };

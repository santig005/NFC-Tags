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
import { canMirror } from './health';
import { parseTimeList } from './localTime';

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

/**
 * The offsets a form offers, in minutes from a window's own deadline.
 *
 * A fixed set rather than a number field, because the schema takes anything from
 * -1440 to 1440 and almost none of it means anything: what people want is a
 * warning shortly before, or a nudge shortly after.
 */
export const OFFSET_CHOICES = [-60, -30, -15, 0, 15, 30] as const;

/**
 * Those choices plus whatever this habit already holds.
 *
 * The union is the point. A seed file can set `offsets_minutes: [0, 20, 45]`,
 * which is valid and has no chip — and a value with no chip is a value the
 * screen shows as unselected and drops on the next save. That is the defect
 * `EDITED_FIELDS` was written to end, arriving one level down, so the widget
 * takes the same answer: what is configured is visible, whether or not anyone
 * anticipated it.
 */
export function offsetChoices(selected: readonly number[]): number[] {
  return [...new Set([...OFFSET_CHOICES, ...selected])].sort((left, right) => left - right);
}

/** An offset as a person reads it. `0` is the deadline itself, not "no offset". */
export function offsetLabel(minutes: number): string {
  if (minutes === 0) return 'When due';

  const size = Math.abs(minutes);
  const hours = Math.floor(size / 60);
  const rest = size % 60;
  const span =
    hours === 0 ? `${rest} m` : rest === 0 ? `${hours} h` : `${hours} h ${String(rest)} m`;

  return `${span} ${minutes > 0 ? 'after' : 'before'}`;
}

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

/**
 * The keys of a definition this form owns, and therefore rebuilds on every save.
 *
 * Everything else is *carried*: read off the definition being edited and put
 * back untouched. The direction matters. Listing what to keep meant a field
 * added to the schema was dropped by the next save of any habit, silently, and
 * that is not hypothetical — `reminders` was lost this way, so raising a goal
 * from the app switched off the habit's nudges without saying so. Listing what
 * is *edited* inverts the failure: a new field survives by default, and the
 * round-trip test below fails the day this list disagrees with the schema.
 */
export const EDITED_FIELDS = [
  'key',
  'name',
  'icon',
  'type',
  'unit',
  'target_value',
  'step_value',
  'schedule',
  'days_of_week',
  'active',
  'health_record',
] as const satisfies readonly (keyof HabitDefinition)[];

/** What a draft carries through an edit without ever showing it. */
export type CarriedFields = Partial<Omit<HabitDefinition, (typeof EDITED_FIELDS)[number]>>;

/** A reminder config under construction, where every key is still optional. */
type ReminderDraft = Partial<NonNullable<HabitDefinition['reminders']>>;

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
  /** Off means the habit is tracked and never nudges about it. */
  remindersOn: boolean;
  /**
   * Which of the two ways of saying *when* is in use.
   *
   * They are alternatives in the schema rather than a preference: `at` replaces
   * `offsets_minutes` entirely when present. A wall clock suits a habit with one
   * deadline a day — "remind me at 20:00 if I have not read yet". An offset
   * suits a habit whose windows close at different hours, which is every `count`
   * habit: water spread across a day wants "fifteen minutes after each one
   * closes", and there is no fixed time that means that.
   */
  reminderMode: 'at' | 'offsets';
  /** `HH:MM` times for `at`, sorted and de-duplicated on the way out. */
  reminderTimes: string[];
  /** Minutes relative to a window's own deadline; negative is before it. */
  reminderOffsets: number[];
  /** Blank for no cap. */
  reminderMaxPerDay: string;
  /** Whether this habit also writes into Health Connect, and as what. */
  healthRecord: 'none' | 'hydration';
  /**
   * Everything the widgets do not touch — reminders, colour, the dedupe and
   * backfill windows. Opaque here on purpose: a field the form cannot show is
   * still a field somebody configured.
   */
  carried: CarriedFields;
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
  // Zero is a real answer here — "configured, and never nudge me today" — which
  // is not the same as no cap at all.
  const cap = number(draft.reminderMaxPerDay, 'The daily reminder cap', true);

  const candidate = {
    // First, so nothing the form owns can be shadowed by a stale copy of it,
    // and so a field nobody here has heard of still reaches the schema.
    ...draft.carried,
    key: draft.key,
    name: draft.name.trim(),
    ...(draft.icon.trim() === '' ? {} : { icon: draft.icon.trim() }),
    type: draft.type,
    ...(draft.unit.trim() === '' ? {} : { unit: draft.unit.trim() }),
    ...(target === undefined ? {} : { target_value: target }),
    ...(step === undefined ? {} : { step_value: step }),
    schedule: scheduleFor(draft, { every, count, ceiling }),
    ...(draft.healthRecord === 'none' ? {} : { health_record: draft.healthRecord }),
    ...(draft.daysOfWeek.length > 0 ? { days_of_week: draft.daysOfWeek } : {}),
    active: draft.active,
    // After the spread, because this is the one carried field the form has
    // opinions about — it edits three keys of it and leaves the rest alone.
    ...remindersFor(draft, cap, problems),
  };

  const parsed = habitDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(issue.message);
  }

  // Refused at save rather than discovered later. A habit that says it mirrors
  // and whose unit cannot be converted writes nothing, silently, forever — which
  // is how somebody believes their water is in Health Connect for a month.
  if (parsed.success && !canMirror(parsed.data as HabitDefinition)) {
    problems.push('Health Connect needs a unit it can measure: use ml or L.');
  }

  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, definition: parsed.data as HabitDefinition };
}

/**
 * The reminder config a draft describes, on top of the one it came from.
 *
 * Partial ownership, stated plainly: the form edits `at`, `offsets_minutes` and
 * `max_per_day`, and everything else in the config — `max_per_window`,
 * `escalate`, `respect_quiet_hours`, `auto_mute_after_ignored` — is whatever it
 * already was. Those have no widget, and a widget is not what decides whether a
 * setting survives being edited.
 *
 * `undefined` rather than an omitted key when reminders are off, because the
 * carried copy is spread in first and an omitted key would leave it standing.
 */
function remindersFor(
  draft: HabitDraft,
  cap: number | undefined,
  problems: string[],
): { reminders: ReminderDraft | undefined } {
  if (!draft.remindersOn) return { reminders: undefined };

  const config: ReminderDraft = { ...draft.carried.reminders };

  if (draft.reminderMode === 'at') {
    if (draft.reminderTimes.length === 0) {
      problems.push('Add a time to be reminded at, or turn reminders off.');
    }
    config.at = parseTimeList(draft.reminderTimes.join(','));
  } else {
    // `at` wins over offsets wherever both are present, so choosing offsets has
    // to actually remove it rather than merely stop writing it.
    delete config.at;
    if (draft.reminderOffsets.length === 0) {
      problems.push('Choose when to be reminded, or turn reminders off.');
    }
    config.offsets_minutes = [...draft.reminderOffsets].sort((left, right) => left - right);
  }

  if (cap === undefined) delete config.max_per_day;
  else config.max_per_day = cap;

  return { reminders: config };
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

/** A definition back into the strings a form edits, plus what it does not. */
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
    remindersOn: definition.reminders !== undefined,
    // A config that names times is in `at` mode by the schema's own rule, since
    // `at` is what would be honoured. Anything else is offsets, including a
    // habit that has no reminders yet and is about to be given some.
    reminderMode: definition.reminders?.at === undefined ? 'offsets' : 'at',
    reminderTimes: [...(definition.reminders?.at ?? [])],
    reminderOffsets: [...(definition.reminders?.offsets_minutes ?? [0])],
    reminderMaxPerDay: text(definition.reminders?.max_per_day),
    healthRecord: definition.health_record ?? 'none',
    carried: carriedFrom(definition),
  };
}

/** The definition minus everything the widgets rebuild. */
function carriedFrom(definition: HabitDefinition): CarriedFields {
  const rest: Record<string, unknown> = { ...definition };
  for (const field of EDITED_FIELDS) delete rest[field];
  return rest as CarriedFields;
}

/** The plan a definition would be versioned as. Mirrors `toHabitPlan`. */
export type { HabitPlan };

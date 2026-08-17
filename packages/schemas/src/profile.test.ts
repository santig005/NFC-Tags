import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { habitDefinitionSchema } from './habit.js';
import type { HabitDefinitionInput, ProfileInput } from './index.js';
import { profileSchema } from './profile.js';

const exampleProfile: unknown = JSON.parse(
  readFileSync(new URL('../../../profiles/example.json', import.meta.url), 'utf8'),
);

function hydration(overrides: Partial<HabitDefinitionInput> = {}): HabitDefinitionInput {
  return {
    key: 'hydration',
    name: 'Hydration',
    type: 'count',
    unit: 'ml',
    target_value: 2500,
    step_value: 500,
    schedule: { kind: 'distributed', start: '07:00', end: '20:00' },
    ...overrides,
  };
}

function profile(overrides: Partial<ProfileInput> = {}): ProfileInput {
  return {
    timezone: 'America/Bogota',
    habits: [hydration()],
    ...overrides,
  };
}

describe('the committed example profile', () => {
  it('is valid', () => {
    const result = profileSchema.safeParse(exampleProfile);
    expect(result.error?.issues).toBeUndefined();
    expect(result.success).toBe(true);
  });
});

describe('defaults', () => {
  it('fills in the day boundary and empty tag list', () => {
    const parsed = profileSchema.parse(profile());
    expect(parsed.day_start).toBe('04:00');
    expect(parsed.tags).toEqual([]);
    expect(parsed.habits[0]?.dedupe_seconds).toBe(10);
    expect(parsed.habits[0]?.backfill_hours).toBe(36);
    expect(parsed.habits[0]?.active).toBe(true);
  });
});

describe('timezone validation', () => {
  it('accepts a real IANA zone', () => {
    expect(profileSchema.safeParse(profile({ timezone: 'Europe/Madrid' })).success).toBe(true);
  });

  it('rejects an invented one', () => {
    // A typo here would silently shift every window boundary.
    const result = profileSchema.safeParse(profile({ timezone: 'America/Bogotá' }));
    expect(result.success).toBe(false);
  });
});

describe('cross-field habit rules', () => {
  it('rejects a habit whose type and schedule disagree', () => {
    const result = habitDefinitionSchema.safeParse(
      hydration({
        type: 'deadline',
        schedule: { kind: 'distributed', start: '07:00', end: '20:00' },
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('needs a "deadline" schedule');
  });

  it('rejects a divisible goal with nothing to divide by', () => {
    const result = habitDefinitionSchema.safeParse(hydration({ step_value: undefined }));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['step_value']);
  });

  it('rejects a deadline that is due when it opens', () => {
    const result = habitDefinitionSchema.safeParse({
      key: 'wind-down',
      name: 'Wind-down',
      type: 'deadline',
      schedule: { kind: 'deadline', opens_at: '21:30', due_at: '21:30' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects duplicate fixed times', () => {
    const result = habitDefinitionSchema.safeParse({
      key: 'medication',
      name: 'Medication',
      type: 'fixed_times',
      step_value: 1,
      schedule: { kind: 'fixed_times', times: ['08:00', '08:00'] },
    });
    expect(result.success).toBe(false);
  });

  it('accepts a wake-relative start without a fixed time', () => {
    const result = habitDefinitionSchema.safeParse(
      hydration({ schedule: { kind: 'distributed', start: 'wake', end: '20:00' } }),
    );
    expect(result.success).toBe(true);
  });
});

describe('quota habits', () => {
  const gym: HabitDefinitionInput = {
    key: 'gym',
    name: 'Gym',
    type: 'quota',
    unit: 'sessions',
    step_value: 1,
    schedule: { kind: 'quota', period: 'week', target_count: 3 },
  };

  it('accepts a weekly target', () => {
    expect(habitDefinitionSchema.safeParse(gym).success).toBe(true);
  });

  it('defaults reminder offsets, since cadence comes from the period', () => {
    const parsed = habitDefinitionSchema.parse({
      ...gym,
      reminders: { max_per_day: 1 },
    });
    expect(parsed.reminders?.offsets_minutes).toEqual([0]);
  });

  it('rejects a target that does not fit in the period', () => {
    const result = habitDefinitionSchema.safeParse({
      ...gym,
      schedule: { kind: 'quota', period: 'week', target_count: 8 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('not enough days');
  });

  it('rejects a quota schedule on a non-quota habit', () => {
    const result = habitDefinitionSchema.safeParse({ ...gym, type: 'count' });
    expect(result.success).toBe(false);
  });
});

describe('profile consistency', () => {
  it('rejects duplicate habit keys', () => {
    const result = profileSchema.safeParse(profile({ habits: [hydration(), hydration()] }));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('Duplicate habit key');
  });

  it('rejects a tag bound to a habit that does not exist', () => {
    // Otherwise the failure surfaces as a tap that silently does nothing.
    const result = profileSchema.safeParse(
      profile({ tags: [{ tag_id: 'k3n9fj2mq7x1', habit_key: 'not-a-habit' }] }),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('unknown habit');
  });

  it('rejects the same tag bound twice', () => {
    const result = profileSchema.safeParse(
      profile({
        tags: [
          { tag_id: 'k3n9fj2mq7x1', habit_key: 'hydration' },
          { tag_id: 'k3n9fj2mq7x1', habit_key: 'hydration' },
        ],
      }),
    );
    expect(result.success).toBe(false);
  });

  it('accepts a per-tag value override', () => {
    const result = profileSchema.safeParse(
      profile({
        tags: [{ tag_id: 'k3n9fj2mq7x1', habit_key: 'hydration', value_override: 250 }],
      }),
    );
    expect(result.success).toBe(true);
  });
});

describe('time formats', () => {
  // A start of 06:00 keeps every case distinct from its end time.
  it.each(['07:00', '7:00', '23:59', '24:00'])('accepts %s', (time) => {
    const result = habitDefinitionSchema.safeParse(
      hydration({ schedule: { kind: 'distributed', start: '06:00', end: time } }),
    );
    expect(result.success).toBe(true);
  });

  it.each(['24:30', '25:00', '7:0', '0700', '07:00:00'])('rejects %s', (time) => {
    const result = habitDefinitionSchema.safeParse(
      hydration({ schedule: { kind: 'distributed', start: '06:00', end: time } }),
    );
    expect(result.success).toBe(false);
  });
});

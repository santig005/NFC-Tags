import { profileSchema } from '@nfc-tags/schemas';
import type { ProfileInput } from '@nfc-tags/schemas';
import { toInstant } from '@nfc-tags/core';
import { createApp } from '../src/app.js';
import { fixedClock } from '../src/clock.js';
import { createDb, runMigrations } from '../src/db/client.js';
import { seedProfile } from '../src/services/seedProfile.js';

/** Fixed-offset zone, so no test depends on the time of year it runs. */
export const TZ = 'America/Bogota';
export const DATE = '2026-07-28';

export const at = (time: string): number => toInstant(DATE, time, TZ);

export const baseProfile: ProfileInput = {
  timezone: TZ,
  day_start: '04:00',
  habits: [
    {
      key: 'hydration',
      name: 'Hydration',
      icon: '💧',
      type: 'count',
      unit: 'ml',
      target_value: 2500,
      step_value: 500,
      schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
      dedupe_seconds: 90,
    },
    {
      key: 'wind-down',
      name: 'Wind-down routine',
      type: 'deadline',
      schedule: { kind: 'deadline', opens_at: '20:00', due_at: '21:30' },
    },
  ],
  tags: [],
};

/** A weekly quota: three gym sessions, nudged at 18:00. */
export const gymProfile: ProfileInput = {
  timezone: TZ,
  day_start: '04:00',
  habits: [
    {
      key: 'gym',
      name: 'Gym',
      icon: '🏋️',
      type: 'quota',
      unit: 'sessions',
      step_value: 1,
      schedule: { kind: 'quota', period: 'week', target_count: 3, preferred_time: '18:00' },
      reminders: { offsets_minutes: [0], max_per_day: 1 },
    },
  ],
  tags: [],
};

export interface TestHarness {
  app: ReturnType<typeof createApp>;
  db: ReturnType<typeof createDb>;
  token: string;
  tagFor: (habitKey: string) => string;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  post: (path: string, body: unknown) => Promise<Response>;
}

export function createHarness(
  options: {
    now?: number;
    profile?: ProfileInput;
    /**
     * When the habits came into existence, if that has to be before `now`.
     *
     * Defaults to `now`, which is right for anything about today. A test about
     * editing a past day needs an account that already existed on that day —
     * otherwise the only thing it can prove is that the habit did not exist yet.
     */
    seededAt?: number;
  } = {},
): TestHarness {
  const now = options.now ?? at('08:00');
  const db = createDb(':memory:');
  runMigrations(db);

  const profile = profileSchema.parse(options.profile ?? baseProfile);
  // Seeded on the same frozen clock as everything else, so `created_at`
  // ordering is deterministic rather than depending on the real time of day.
  const seed = seedProfile(db, profile, { now: options.seededAt ?? now });
  const app = createApp(db, { clock: fixedClock(now) });

  const authHeaders = { authorization: `Bearer ${seed.deviceToken}` };

  // `app.request` is sync-or-async depending on the handler; normalise it.
  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    Promise.resolve(
      app.request(path, {
        ...init,
        headers: { ...authHeaders, ...(init.headers ?? {}) },
      }),
    );

  return {
    app,
    db,
    token: seed.deviceToken,
    tagFor: (habitKey) => {
      const tag = seed.tags.find((candidate) => candidate.habitKey === habitKey);
      if (!tag) throw new Error(`No tag seeded for habit "${habitKey}"`);
      return tag.tagId;
    },
    request,
    post: (path, body) =>
      request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
  };
}

let counter = 0;
export function nextClientEventId(): string {
  counter += 1;
  return `test-event-${String(counter).padStart(6, '0')}`;
}

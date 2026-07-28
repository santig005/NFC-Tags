import { describe, it, expect } from 'vitest';
import {
  logEventBatchRequestSchema,
  logEventRequestSchema,
  logEventResponseSchema,
} from './api.js';
import type { LogEventRequestInput } from './api.js';

function request(overrides: Partial<LogEventRequestInput> = {}): LogEventRequestInput {
  return { client_event_id: '01J8XABCDEF0', tag_id: 'k3n9fj2mq7x1', ...overrides };
}

describe('log event request', () => {
  it('accepts a tag tap', () => {
    const parsed = logEventRequestSchema.parse(request({ source: 'nfc' }));
    expect(parsed.source).toBe('nfc');
  });

  it('accepts a habit key instead of a tag', () => {
    const parsed = logEventRequestSchema.parse(
      request({ tag_id: undefined, habit_key: 'hydration', source: 'shortcut' }),
    );
    expect(parsed.habit_key).toBe('hydration');
  });

  it('defaults an unspecified source to api', () => {
    expect(logEventRequestSchema.parse(request()).source).toBe('api');
  });

  it('requires exactly one of tag_id or habit_key', () => {
    expect(logEventRequestSchema.safeParse(request({ habit_key: 'hydration' })).success).toBe(false);
    expect(
      logEventRequestSchema.safeParse(request({ tag_id: undefined, habit_key: undefined })).success,
    ).toBe(false);
  });

  it('requires an idempotency key long enough to be unique', () => {
    expect(logEventRequestSchema.safeParse(request({ client_event_id: 'abc' })).success).toBe(false);
  });

  it('rejects a non-positive value', () => {
    expect(logEventRequestSchema.safeParse(request({ value: 0 })).success).toBe(false);
    expect(logEventRequestSchema.safeParse(request({ value: -500 })).success).toBe(false);
  });

  it('requires an explicit offset on timestamps', () => {
    // A bare local timestamp cannot be placed on a timeline.
    expect(
      logEventRequestSchema.safeParse(request({ occurred_at: '2026-07-28T14:03:11-05:00' })).success,
    ).toBe(true);
    expect(
      logEventRequestSchema.safeParse(request({ occurred_at: '2026-07-28T14:03:11' })).success,
    ).toBe(false);
  });
});

describe('batch ingest', () => {
  it('accepts an offline queue drain', () => {
    const parsed = logEventBatchRequestSchema.parse({
      events: [request({ client_event_id: '01J8XAAAAAA0' }), request({ client_event_id: '01J8XBBBBBB0' })],
    });
    expect(parsed.events).toHaveLength(2);
  });

  it('refuses an empty or unbounded batch', () => {
    expect(logEventBatchRequestSchema.safeParse({ events: [] }).success).toBe(false);
    const tooMany = Array.from({ length: 201 }, (_, i) =>
      request({ client_event_id: `01J8X${String(i).padStart(7, '0')}` }),
    );
    expect(logEventBatchRequestSchema.safeParse({ events: tooMany }).success).toBe(false);
  });
});

describe('log event response', () => {
  it('always carries a displayable message', () => {
    const result = logEventResponseSchema.safeParse({ status: 'applied' });
    expect(result.success).toBe(false);
  });

  it('accepts a full applied response', () => {
    const result = logEventResponseSchema.safeParse({
      status: 'applied',
      habit: { key: 'hydration', name: 'Hydration', icon: '💧' },
      progress: {
        done: 1500,
        target: 2500,
        unit: 'ml',
        behind_by: 0,
        remaining: 1000,
        next_due_at: '2026-07-28T17:24:00-05:00',
        windows_satisfied: 3,
        windows_total: 5,
      },
      message: '1.5 L of 2.5 L · on track',
      streak_days: 6,
    });
    expect(result.success).toBe(true);
  });

  it('accepts a minimal rejection', () => {
    const result = logEventResponseSchema.safeParse({
      status: 'unbound',
      message: 'This tag is not bound to a habit yet',
      reason: 'unbound',
    });
    expect(result.success).toBe(true);
  });
});

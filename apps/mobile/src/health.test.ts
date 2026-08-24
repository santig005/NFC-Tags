/**
 * The rules about mirroring, away from the platform that does it.
 *
 * The ones worth pinning are all refusals: this writes into somebody's health
 * record, so being wrong is worse here than being absent, and every case below
 * is a case where the honest answer is to write nothing.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import type { HealthAvailability, HealthSink } from './health';
import { canMirror, millilitresOf, mirror, unmirror } from './health';

const water = (over: Partial<HabitDefinition> = {}): HabitDefinition =>
  ({
    key: 'hydration',
    name: 'Water',
    type: 'count',
    unit: 'ml',
    target_value: 2000,
    step_value: 800,
    schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
    health_record: 'hydration',
    dedupe_seconds: 10,
    backfill_hours: 36,
    active: true,
    ...over,
  }) as HabitDefinition;

function sink(over: Partial<HealthSink> = {}) {
  const written: { id: string; ml: number; at: number }[] = [];
  const removed: string[] = [];

  const base: HealthSink = {
    status: async () => 'available' as HealthAvailability,
    hasPermission: async () => true,
    requestPermission: async () => true,
    writeHydration: async (id, ml, at) => {
      written.push({ id, ml, at });
    },
    removeHydration: async (id) => {
      removed.push(id);
    },
  };

  return { sink: { ...base, ...over }, written, removed };
}

const entry = (
  over: Partial<{ clientEventId: string; value: number; occurredAt: number }> = {},
) => ({
  clientEventId: 'evt-00000001',
  value: 800,
  occurredAt: 1_787_500_000_000,
  ...over,
});

describe('what an entry is worth', () => {
  it('takes millilitres as they are', () => {
    expect(millilitresOf(water(), 800)).toBe(800);
  });

  it('converts litres, which is the other symbol of measurement', () => {
    expect(millilitresOf(water({ unit: 'L' }), 1.5)).toBe(1500);
  });

  it('refuses a unit whose size it does not know', () => {
    // "Two glasses" is not 500 ml unless somebody says so, and inventing the
    // number would be inventing data in a health record.
    expect(millilitresOf(water({ unit: 'glass' }), 2)).toBeNull();
    expect(millilitresOf(water({ unit: null }), 2)).toBeNull();
  });

  it('refuses a habit that never asked to be mirrored', () => {
    expect(millilitresOf(water({ health_record: undefined }), 800)).toBeNull();
  });

  it('refuses a value that is not a quantity', () => {
    expect(millilitresOf(water(), 0)).toBeNull();
    expect(millilitresOf(water(), -100)).toBeNull();
    expect(millilitresOf(water(), Number.NaN)).toBeNull();
  });
});

describe('whether a habit could ever mirror', () => {
  it('says no to one that says it mirrors and cannot', () => {
    // What the form refuses to save. The silent version of this is how somebody
    // believes their water is in Health Connect for a month.
    expect(canMirror(water({ unit: 'glass' }))).toBe(false);
  });

  it('says yes to one that does not mirror at all', () => {
    expect(canMirror(water({ health_record: undefined, unit: 'glass' }))).toBe(true);
  });
});

describe('offering a batch', () => {
  it('writes what it can, with the tap own key', async () => {
    const { sink: platform, written } = sink();
    const report = await mirror(platform, [{ habit: water(), entry: entry() }]);

    expect(report).toMatchObject({ written: 1, unconvertible: 0, blocked: null });
    // The key is the whole idempotency argument: Health Connect deduplicates on
    // it, so a replayed queue or a restored phone cannot double the water.
    expect(written[0]?.id).toBe('evt-00000001');
    expect(written[0]?.ml).toBe(800);
  });

  it('asks the platform once for a batch, not once per glass', async () => {
    let asked = 0;
    const { sink: platform } = sink({
      hasPermission: async () => {
        asked += 1;
        return true;
      },
    });

    await mirror(platform, [
      { habit: water(), entry: entry({ clientEventId: 'evt-a0000001' }) },
      { habit: water(), entry: entry({ clientEventId: 'evt-b0000001' }) },
    ]);

    expect(asked).toBe(1);
  });

  it('does nothing at all, and says why, when the permission is refused', async () => {
    const { sink: platform, written } = sink({ hasPermission: async () => false });
    const report = await mirror(platform, [{ habit: water(), entry: entry() }]);

    expect(report.blocked).toBe('no_permission');
    expect(written).toHaveLength(0);
  });

  it('distinguishes a provider that needs updating from one that is absent', async () => {
    const { sink: platform } = sink({ status: async () => 'update_required' });
    expect((await mirror(platform, [{ habit: water(), entry: entry() }])).blocked).toBe(
      'update_required',
    );
  });

  it('counts an entry it could not convert rather than dropping it quietly', async () => {
    const { sink: platform, written } = sink();
    const report = await mirror(platform, [
      { habit: water({ unit: 'glass' }), entry: entry() },
      { habit: water(), entry: entry({ clientEventId: 'evt-b0000001' }) },
    ]);

    expect(report).toMatchObject({ written: 1, unconvertible: 1 });
    expect(written).toHaveLength(1);
  });

  it('never touches the platform for a batch that mirrors nothing', async () => {
    // The common case on most phones. A binder call per log for habits that
    // opted out would be pure cost on the path a tap is measured against.
    let asked = 0;
    const { sink: platform } = sink({
      status: async () => {
        asked += 1;
        return 'available';
      },
    });

    await mirror(platform, [{ habit: water({ health_record: undefined }), entry: entry() }]);
    expect(asked).toBe(0);
  });

  it('survives a platform that throws, because the entry is already recorded', async () => {
    const { sink: platform } = sink({
      writeHydration: async () => {
        throw new Error('binder died');
      },
    });

    const report = await mirror(platform, [{ habit: water(), entry: entry() }]);
    expect(report.written).toBe(0);
  });

  it('survives a platform that throws on the question itself', async () => {
    const { sink: platform } = sink({
      status: async () => {
        throw new Error('no provider');
      },
    });

    expect((await mirror(platform, [{ habit: water(), entry: entry() }])).blocked).toBe(
      'unavailable',
    );
  });
});

describe('taking one back', () => {
  it('removes by the same key that wrote it', async () => {
    const { sink: platform, removed } = sink();
    expect(await unmirror(platform, 'evt-00000001')).toBe(true);
    expect(removed).toEqual(['evt-00000001']);
  });

  it('treats removing what was never there as done', async () => {
    // An undo of an entry made before this existed. The local void already
    // happened; there is nothing for a person to act on here.
    const { sink: platform } = sink({
      removeHydration: async () => {
        throw new Error('no such record');
      },
    });

    expect(await unmirror(platform, 'evt-00000001')).toBe(false);
  });
});

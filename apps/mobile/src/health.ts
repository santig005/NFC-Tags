/**
 * Mirroring an entry into Health Connect, and the rules about when not to.
 *
 * The port is here and its one implementation is in `healthConnect.ts`, the same
 * arrangement `ReminderScheduler`, `LabelSink` and `SpoolSource` use — so
 * everything in this file runs in Node under vitest with no device and no
 * platform, and the decisions are checkable rather than buried in a call site.
 *
 * Three rules hold this together, and the first is the important one.
 *
 * **It is a mirror, never the record.** The log in this phone's database is what
 * a habit is made of; Health Connect is a copy for other apps to read. So
 * nothing here may fail a tap, delay one, or run before the entry is stored. A
 * phone with Health Connect uninstalled, the permission refused, or the provider
 * mid-update records habits exactly as well as one without.
 *
 * **Idempotent by the tap's own key.** Health Connect deduplicates on
 * `clientRecordId`, and what goes in there is `client_event_id` — already the
 * idempotency key for the queue and the spool handoff. Writing the same entry
 * twice cannot double the water, which is what makes the third rule safe.
 *
 * **Self-healing rather than transactional.** A write that fails is not queued
 * or retried in place. Every sync re-offers the recent entries, and because the
 * key deduplicates, re-offering costs nothing and repairs anything a refused
 * permission or a sleeping provider dropped. There is no "mirrored" column,
 * because a column would be a second thing to keep true.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';

/** What Health Connect says about itself before anybody is asked for anything. */
export type HealthAvailability = 'available' | 'unavailable' | 'update_required';

/** The platform, behind a shape that can be faked in a test. */
export interface HealthSink {
  status(): Promise<HealthAvailability>;
  hasPermission(): Promise<boolean>;
  /** Opens Health Connect's own screen. Does not wait for an answer. */
  requestPermission(): Promise<boolean>;
  writeHydration(clientRecordId: string, millilitres: number, at: number): Promise<void>;
  removeHydration(clientRecordId: string): Promise<void>;
}

/** An entry as this module needs it, which is less than the log holds. */
export interface MirrorableEntry {
  clientEventId: string;
  value: number;
  occurredAt: number;
}

/**
 * How many millilitres an entry is worth, or null for one that must not be
 * written.
 *
 * Null in three different situations that deserve to stay distinguishable at the
 * call site, which is why this returns null rather than throwing: the habit does
 * not mirror at all, the habit mirrors but its unit cannot be converted, or the
 * value is not a positive quantity.
 *
 * The unit list is deliberately short. `l` and `ml` are the two the schema's own
 * comment describes as symbols of measurement rather than nouns, and anything
 * else is a unit somebody invented — "glasses", "bottles" — whose size this code
 * does not know. Guessing 250 ml for a glass would be inventing data in a health
 * record, which is the one place that is least acceptable.
 */
export function millilitresOf(habit: HabitDefinition, value: number): number | null {
  if (habit.health_record !== 'hydration') return null;
  if (!Number.isFinite(value) || value <= 0) return null;

  const unit = (habit.unit ?? '').trim().toLowerCase();
  if (unit === 'ml') return value;
  if (unit === 'l' || unit === 'litre' || unit === 'liter') return value * 1000;
  return null;
}

/**
 * Whether a habit's configuration could ever produce a write.
 *
 * Used by the form to refuse a habit that says it mirrors and cannot, rather
 * than saving one that quietly never writes. The silent version of this is how
 * somebody ends up believing their water is in Health Connect for a month.
 */
export function canMirror(habit: HabitDefinition): boolean {
  return habit.health_record !== 'hydration' || millilitresOf(habit, 1) !== null;
}

export interface MirrorReport {
  written: number;
  /** Entries a habit wanted mirrored that could not be converted. */
  unconvertible: number;
  /** Why nothing was written, when nothing was. */
  blocked: 'unavailable' | 'update_required' | 'no_permission' | null;
  /** Writes the platform refused. Swallowed, never lost — see `lastError`. */
  failed: number;
  /**
   * What the platform said about the last refusal.
   *
   * Carried out rather than dropped because a mirror that fails silently is the
   * failure mode this whole file is written against: the local log is right, the
   * screen is right, Health Connect is short, and nothing anywhere says why.
   */
  lastError: string | null;
}

/**
 * Offers a batch of entries to Health Connect.
 *
 * Checks availability and permission once for the batch rather than per entry:
 * the answer cannot change inside one pass, and asking once is the difference
 * between one binder call and one per glass of water.
 *
 * Never throws. A caller is a logging path or a sync, and neither has anything
 * useful to do with an exception from a mirror.
 */
export async function mirror(
  sink: HealthSink,
  entries: readonly { habit: HabitDefinition; entry: MirrorableEntry }[],
): Promise<MirrorReport> {
  const report: MirrorReport = {
    written: 0,
    unconvertible: 0,
    blocked: null,
    failed: 0,
    lastError: null,
  };

  const wanted = entries.filter(({ habit }) => habit.health_record === 'hydration');
  if (wanted.length === 0) return report;

  const status = await safely(() => sink.status(), 'unavailable' as HealthAvailability);
  if (status !== 'available') {
    report.blocked = status === 'update_required' ? 'update_required' : 'unavailable';
    return report;
  }

  if (!(await safely(() => sink.hasPermission(), false))) {
    report.blocked = 'no_permission';
    return report;
  }

  for (const { habit, entry } of wanted) {
    const millilitres = millilitresOf(habit, entry.value);
    if (millilitres === null) {
      report.unconvertible += 1;
      continue;
    }

    try {
      await sink.writeHydration(entry.clientEventId, millilitres, entry.occurredAt);
      report.written += 1;
    } catch (cause) {
      report.failed += 1;
      report.lastError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  return report;
}

/**
 * Takes an entry back out, by the key that put it in.
 *
 * Silent about everything: an undo of an entry made before this existed, or on a
 * phone where the permission was refused at the time, has nothing to remove and
 * has still done what it was asked. The local void already happened.
 */
export async function unmirror(sink: HealthSink, clientEventId: string): Promise<boolean> {
  return safely(async () => {
    await sink.removeHydration(clientEventId);
    return true;
  }, false);
}

async function safely<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run();
  } catch {
    return fallback;
  }
}

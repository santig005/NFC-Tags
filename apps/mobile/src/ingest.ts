/**
 * The other side of the seam: a file per tap becomes a row in the queue.
 *
 * The Kotlin layer captures and never sends; this is where JS takes ownership.
 * The order matters and is the whole safety argument: **append first, delete
 * second.** Crashing in between re-ingests the file next time, which is harmless
 * because `append` keeps the first write and the id was generated at the tap.
 * Deleting first would lose a tap for good, which is the one thing this system
 * promises never to do.
 *
 * A file that cannot be parsed is left alone rather than deleted. It is the only
 * evidence that something went wrong at the moment of a tap, it is bounded — one
 * file per tap — and it is surfaced separately so it reads as a fault rather
 * than as a tap still on its way.
 */

import type { QueueStorage, QueuedEvent } from '@nfc-tags/client';

/**
 * Reading and removing spool files, as a port.
 *
 * `expo-file-system` only exists on a device. The interesting logic here is the
 * ordering and the parsing, and neither needs a filesystem to be wrong.
 */
export interface SpoolSource {
  list(): Promise<string[]>;
  read(name: string): Promise<string>;
  remove(name: string): Promise<void>;
}

export interface IngestResult {
  /** Taps that became queue entries on this run. */
  ingested: number;
  /** Files that are still there because they could not be understood. */
  unreadable: string[];
  /**
   * Taps this phone could not attribute to a habit, because it has never been
   * told what their sticker means. They are queued and will be resolved by the
   * server; they just do not count on screen until then.
   */
  unattributed: number;
}

/**
 * Where a captured tap goes so that it counts *before* it is delivered.
 *
 * A port rather than a database handle for the same reason `SpoolSource` is one:
 * the interesting logic here is ordering and parsing, and neither needs SQLite
 * to be wrong. It returns whether the tap could be attributed, because a sticker
 * this phone has never heard of is a real outcome rather than a failure.
 */
export interface LocalRecorder {
  record(entry: SpoolEntry): Promise<boolean>;
}

/**
 * What `TapSpool.write` puts in the file. Kept narrow on purpose: this is a
 * contract with Kotlin, and every field it does not need is a field that can
 * drift apart across two languages.
 */
export interface SpoolEntry {
  client_event_id: string;
  tag_id: string;
  occurred_at: number;
}

export function parseSpoolEntry(text: string): SpoolEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Partial<SpoolEntry>;

  if (typeof candidate.client_event_id !== 'string' || candidate.client_event_id.length === 0) {
    return null;
  }
  if (typeof candidate.tag_id !== 'string' || candidate.tag_id.length === 0) return null;
  // A tap with no time is a tap the server would date to whenever it arrived,
  // which is exactly the failure the spool exists to prevent.
  if (typeof candidate.occurred_at !== 'number' || !Number.isFinite(candidate.occurred_at)) {
    return null;
  }

  return {
    client_event_id: candidate.client_event_id,
    tag_id: candidate.tag_id,
    occurred_at: candidate.occurred_at,
  };
}

export function toQueuedEvent(entry: SpoolEntry): QueuedEvent {
  return {
    client_event_id: entry.client_event_id,
    kind: 'log',
    tag_id: entry.tag_id,
    // Always `nfc`: this path exists only for hardware taps, and the engine's
    // debounce depends on being told the truth about where an entry came from.
    source: 'nfc',
    occurred_at: entry.occurred_at,
    status: 'pending',
    attempts: 0,
    // Due immediately. Backoff only ever pushes this forward, after a failure.
    next_attempt_at: entry.occurred_at,
  };
}

export async function ingestSpool(
  source: SpoolSource,
  storage: QueueStorage,
  recorder?: LocalRecorder,
): Promise<IngestResult> {
  const names = await source.list();
  const unreadable: string[] = [];
  let ingested = 0;
  let unattributed = 0;

  for (const name of names) {
    let entry: SpoolEntry | null = null;
    try {
      entry = parseSpoolEntry(await source.read(name));
    } catch {
      entry = null;
    }

    if (!entry) {
      unreadable.push(name);
      continue;
    }

    // The queue first, always: it is what guarantees the tap is delivered, and
    // it is the half that must not be skipped if recording locally throws.
    await storage.append(toQueuedEvent(entry));

    if (recorder) {
      try {
        if (!(await recorder.record(entry))) unattributed += 1;
      } catch {
        // A tap that reached the queue is not lost, so a local write that fails
        // costs visibility rather than data — and the snapshot brings it back.
        unattributed += 1;
      }
    }

    await source.remove(name);
    ingested += 1;
  }

  return { ingested, unreadable, unattributed };
}

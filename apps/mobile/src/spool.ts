/**
 * The JS side of the seam.
 *
 * `Paths.document` is the app's `filesDir`, which is exactly where the Kotlin
 * writes. This module is the only place that knows that, so the two halves can
 * disagree in exactly one file rather than everywhere.
 *
 * Reading the metrics is the stopwatch's half and stays for as long as the
 * measurement does. `spoolSource` is the real one: it hands the ingestion in
 * [ingest.ts](ingest.ts) the three operations it needs and nothing else.
 */

import { Directory, File, Paths } from 'expo-file-system';
import type { SpoolSource } from './ingest';
import type { LabelSink } from './labels';
import { LABELS_FILE } from './labels';
import type { MetricRecord } from './marks';

/** Must match `TapSpool.DIRECTORY` and `TapMetrics.DIRECTORY`. */
const SPOOL_DIRECTORY = 'spool';
const METRICS_DIRECTORY = 'metrics';

function jsonFilesIn(name: string): File[] {
  const directory = new Directory(Paths.document, name);
  if (!directory.exists) return [];

  return directory
    .list()
    .filter((entry): entry is File => entry instanceof File)
    .filter((entry) => entry.name.endsWith('.json'));
}

export interface SampleRead {
  records: MetricRecord[];
  /** Files that were there and could not be read, rather than silence. */
  unreadable: string[];
}

export async function readSamples(): Promise<SampleRead> {
  const records: MetricRecord[] = [];
  const unreadable: string[] = [];

  for (const file of jsonFilesIn(METRICS_DIRECTORY)) {
    try {
      const parsed: unknown = JSON.parse(await file.text());
      if (isMetricRecord(parsed)) records.push(parsed);
      else unreadable.push(file.name);
    } catch {
      unreadable.push(file.name);
    }
  }

  return { records, unreadable };
}

/**
 * How many taps have been captured but not yet handed to the queue.
 *
 * Normally zero: ingestion runs on every sync and empties this. A number that
 * stays up means the files are there and something is refusing to read them.
 */
export function pendingSpoolCount(): number {
  return jsonFilesIn(SPOOL_DIRECTORY).length;
}

/**
 * Where the label cache is written, so the tap can name a sticker.
 *
 * Temporary file then rename, the same contract the Kotlin honours writing the
 * spool — in the opposite direction. Kotlin reads this on the critical path of a
 * tap and must never see half an object.
 */
export function labelSink(): LabelSink {
  return {
    async write(contents: string) {
      const temporary = new File(Paths.document, `${LABELS_FILE}.tmp`);
      if (temporary.exists) temporary.delete();

      temporary.create();
      temporary.write(contents);

      const target = new File(Paths.document, LABELS_FILE);
      if (target.exists) target.delete();
      temporary.move(target);
    },
  };
}

/** The spool as the ingestion sees it: list, read, remove. */
export function spoolSource(): SpoolSource {
  return {
    async list() {
      return jsonFilesIn(SPOOL_DIRECTORY).map((file) => file.name);
    },
    async read(name) {
      return new File(Paths.document, SPOOL_DIRECTORY, name).text();
    },
    async remove(name) {
      new File(Paths.document, SPOOL_DIRECTORY, name).delete();
    },
  };
}

/**
 * Between runs, so one experiment's numbers are not read as another's.
 *
 * Metrics only. The spool used to be cleared alongside them, back when nothing
 * consumed it and a stale file was just noise — now a spool file is a tap that
 * has not reached the server, and deleting it would lose the one thing this
 * whole design promises to keep.
 */
export function clearSamples(): void {
  const directory = new Directory(Paths.document, METRICS_DIRECTORY);
  if (directory.exists) directory.delete();
}

function isMetricRecord(value: unknown): value is MetricRecord {
  if (typeof value !== 'object' || value === null) return false;

  const candidate = value as Partial<MetricRecord>;
  return (
    typeof candidate.client_event_id === 'string' &&
    typeof candidate.recorded_at === 'number' &&
    typeof candidate.marks === 'object' &&
    candidate.marks !== null
  );
}

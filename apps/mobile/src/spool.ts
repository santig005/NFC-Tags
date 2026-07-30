/**
 * The JS side of the seam, for now only reading.
 *
 * Ingesting the spool into a durable queue is the next piece; this module exists
 * to prove the two halves agree about where the files are, and to let the phone
 * show its own numbers without a cable. `Paths.document` is the app's `filesDir`,
 * which is exactly where the Kotlin writes.
 */

import { Directory, File, Paths } from 'expo-file-system';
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
 * How many taps are waiting to be ingested.
 *
 * Nothing consumes the spool yet, so this only ever grows — which is the honest
 * thing to show: it is the count of taps the server does not know about.
 */
export function pendingSpoolCount(): number {
  return jsonFilesIn(SPOOL_DIRECTORY).length;
}

/** Between runs, so one experiment's numbers are not read as another's. */
export function clearEverything(): void {
  for (const name of [SPOOL_DIRECTORY, METRICS_DIRECTORY]) {
    const directory = new Directory(Paths.document, name);
    if (directory.exists) directory.delete();
  }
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

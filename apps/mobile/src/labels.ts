/**
 * Keeping the tap's vocabulary current.
 *
 * The chip carries an opaque id, so at the moment of a tap the phone knows *which
 * sticker* and nothing else. This is the cache that lets the confirmation say
 * "Water" instead of "Recorded": the server's tag list, flattened to
 * `id → label`, written where the Kotlin can read it in a millisecond.
 *
 * **Staleness here is cosmetic, never corrupting.** A tap sends the tag id — never
 * a label, never an amount — so the server resolves what it means when it applies
 * it. A cache a week out of date can name a notification wrong; it cannot record
 * the wrong thing. That is what makes refreshing it lazily an honest choice
 * rather than a shortcut.
 *
 * So it refreshes on the same schedule as a drain, unconditionally. A tag list is
 * a handful of rows and the sync already has the radio awake; making it
 * conditional with an `ETag` would save bytes that are not being spent. Worth
 * revisiting when a list is long enough to notice, and not before.
 */

import type { ApiClient } from '@nfc-tags/client';

/** Where Kotlin looks. Must match `TapLabels.FILE_NAME`. */
export const LABELS_FILE = 'labels.json';

export interface LabelFile {
  tags: Record<string, string>;
}

/**
 * Writing the file, as a port — the same reason the spool has one. The atomic
 * rename is the contract: Kotlin must never read a half-written object.
 */
export interface LabelSink {
  write(contents: string): Promise<void>;
}

/**
 * The part of the server's tag view this cares about.
 *
 * Narrower than the contract on purpose: naming a habit needs three fields, and
 * a function that asks for exactly those is one a test can call without
 * constructing a whole `TagView`. The screens do import the real type — the
 * dashboard renders shapes too nested to restate honestly — so `@nfc-tags/schemas`
 * is now a declared dependency of this app rather than something it structurally
 * imitates.
 */
export interface TagRow {
  tag_id: string;
  habit_key: string | null;
  label: string | null;
  /**
   * What this sticker is worth, when it differs from the habit's step. Named
   * here because the phone now resolves a tap itself and needs the amount, not
   * only the name — see `bindings.ts`.
   */
  value_override: number | null;
  active: boolean;
}

/**
 * What a tag is called, in the order of preference a person would use.
 *
 * The per-tag label wins because it is the more specific thing someone typed:
 * two stickers can both log water and be called "kitchen" and "desk".
 */
export function labelsFrom(tags: TagRow[]): LabelFile {
  const entries: Record<string, string> = {};

  for (const tag of tags) {
    if (!tag.active) continue;

    const name = tag.label ?? tag.habit_key;
    if (name) entries[tag.tag_id] = name;
  }

  return { tags: entries };
}

/**
 * The tag list, or null when the server could not be reached.
 *
 * Split from writing the file because the same response now has two consumers:
 * the names Kotlin shows on a tap, and the bindings the engine needs to know
 * which habit a sticker means. Fetching it twice for that would be two round
 * trips for one answer.
 *
 * **Never throws**: this runs inside a sync whose actual job is delivering taps,
 * and failing to refresh a name must not turn a successful drain into a failure.
 */
export async function fetchTags(api: Pick<ApiClient, 'tags'>): Promise<TagRow[] | null> {
  try {
    return (await api.tags()) .tags;
  } catch {
    return null;
  }
}

/**
 * Writes the cache, and reports how many stickers the tap can now name.
 *
 * Being offline leaves the previous file in place, which is exactly right — an
 * old name beats no name.
 */
export async function refreshLabels(
  api: Pick<ApiClient, 'tags'>,
  sink: LabelSink,
): Promise<number | null> {
  const tags = await fetchTags(api);
  if (tags === null) return null;

  // The write is guarded too, not only the fetch. Splitting this function moved
  // the write outside the original `try` and quietly broke the "never throws"
  // contract above — a full disk would have turned a successful drain into a
  // failed sync. The test that caught it is worth keeping in mind: the promise
  // this makes is about the whole operation, not about the network half.
  try {
    return await writeLabels(tags, sink);
  } catch {
    return null;
  }
}

/** Writes the cache. Throws on a write failure; callers inside a sync guard it. */
export async function writeLabels(tags: TagRow[], sink: LabelSink): Promise<number> {
  const file = labelsFrom(tags);
  await sink.write(JSON.stringify(file));
  return Object.keys(file.tags).length;
}

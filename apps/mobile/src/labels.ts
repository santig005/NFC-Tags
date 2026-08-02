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
 * Refreshes the cache from the server.
 *
 * Returns how many stickers the tap can now name, or `null` when the server
 * could not be reached. **Never throws**: this runs inside a sync whose actual
 * job is delivering taps, and failing to refresh a label must not turn a
 * successful drain into a failure. Being offline leaves the previous file in
 * place, which is exactly right — an old name beats no name.
 */
export async function refreshLabels(
  api: Pick<ApiClient, 'tags'>,
  sink: LabelSink,
): Promise<number | null> {
  try {
    const response = await api.tags();
    const file = labelsFrom(response.tags);
    await sink.write(JSON.stringify(file));
    return Object.keys(file.tags).length;
  } catch {
    return null;
  }
}

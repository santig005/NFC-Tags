import type { TagView } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import type { BoundSticker, LabelSink } from './labels';
import { labelsFrom, localLabels, refreshLabels } from './labels';

// The contract's own shape, so a field added to it shows up here rather than in
// a fake that quietly drifted away from what the server sends.
const tag = (over: Partial<TagView> = {}): TagView => ({
  tag_id: 'abc',
  habit_key: 'hydration',
  label: null,
  value_override: null,
  active: true,
  last_event_at: null,
  ...over,
});

describe('labelsFrom', () => {
  it('prefers the sticker label over the habit key', () => {
    expect(labelsFrom([tag({ label: 'Kitchen water' })]).tags).toEqual({ abc: 'Kitchen water' });
  });

  it('falls back to the habit when a sticker has no label of its own', () => {
    expect(labelsFrom([tag()]).tags).toEqual({ abc: 'hydration' });
  });

  it('skips a retired sticker, so the tap stops naming something removed', () => {
    expect(labelsFrom([tag({ active: false })]).tags).toEqual({});
  });

  it('skips a minted sticker that is not bound to anything yet', () => {
    expect(labelsFrom([tag({ habit_key: null, label: null })]).tags).toEqual({});
  });
});

describe('refreshLabels', () => {
  function sink(): LabelSink & { written: string[] } {
    const written: string[] = [];
    return {
      written,
      async write(contents) {
        written.push(contents);
      },
    };
  }

  it('writes the flattened map and reports how many it named', async () => {
    const target = sink();
    const count = await refreshLabels(
      { tags: async () => ({ tags: [tag(), tag({ tag_id: 'def', label: 'Gym' })] }) },
      target,
    );

    expect(count).toBe(2);
    expect(JSON.parse(target.written[0] ?? '{}')).toEqual({
      tags: { abc: 'hydration', def: 'Gym' },
    });
  });

  it('leaves the previous file alone when the server cannot be reached', async () => {
    const target = sink();
    const count = await refreshLabels(
      {
        tags: async () => {
          throw new Error('offline');
        },
      },
      target,
    );

    // An old name beats no name, and a failed refresh must never surface as a
    // failed sync — delivering taps is what the sync is actually for.
    expect(count).toBeNull();
    expect(target.written).toEqual([]);
  });

  it('does not throw when writing the cache fails', async () => {
    const failing: LabelSink = {
      async write() {
        throw new Error('disk full');
      },
    };

    await expect(
      refreshLabels({ tags: async () => ({ tags: [tag()] }) }, failing),
    ).resolves.toBeNull();
  });
});

/**
 * What a tap is called, built from what this phone holds.
 *
 * Two days of daily use produced one complaint: every tap said "Tap recorded"
 * instead of naming the habit. Two defects stacked, and both were the same
 * omission — the ownership inversion that `tag_bindings` went through had never
 * reached this file.
 *
 * The file was fed from the *server's* tag list, so a sticker written on the
 * phone had no entry at all and Kotlin fell through to its generic string. And
 * even a sticker the server knew about would have been named by its `habit_key`
 * — a slug the engine uses, not the word somebody chose.
 */
describe('localLabels', () => {
  const habits = [
    { key: 'hydration', name: 'Water' },
    { key: 'reading', name: 'Read for 5 minutes' },
  ];

  const sticker = (over: Partial<BoundSticker> = {}): BoundSticker => ({
    tagId: 'k3n9fj2mq7x1',
    habitKey: 'hydration',
    label: null,
    active: true,
    ...over,
  });

  it('names a tap with the habit as it is written, not with its key', () => {
    // "hydration recorded" is a slug leaking into a notification. The whole
    // point of the cache is that the confirmation reads like a sentence.
    expect(localLabels([sticker()], habits).tags).toEqual({ k3n9fj2mq7x1: 'Water' });
  });

  it('names a sticker the server has never heard of', () => {
    // The defect exactly. This list comes from the device now, so a chip written
    // sixty seconds ago and never synced still names itself.
    const minted = sticker({ tagId: 'fresh2mint99a', habitKey: 'reading' });
    expect(localLabels([minted], habits).tags).toEqual({ fresh2mint99a: 'Read for 5 minutes' });
  });

  it('lets a per-sticker label win over the habit name', () => {
    // Two chips can both log water and be called "kitchen" and "desk".
    expect(localLabels([sticker({ label: 'kitchen' })], habits).tags).toEqual({
      k3n9fj2mq7x1: 'kitchen',
    });
  });

  it('falls back to the key rather than to nothing', () => {
    // A slug in a notification is poor; "Tap recorded" is worse.
    expect(localLabels([sticker({ habitKey: 'gym' })], habits).tags).toEqual({
      k3n9fj2mq7x1: 'gym',
    });
  });

  it('leaves out a retired sticker', () => {
    expect(localLabels([sticker({ active: false })], habits).tags).toEqual({});
  });
});

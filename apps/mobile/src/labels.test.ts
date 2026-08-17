import type { TagView } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import type { LabelSink } from './labels';
import { labelsFrom, refreshLabels } from './labels';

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

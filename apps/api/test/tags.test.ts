import type { TagListResponse, TagView } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import { events } from '../src/db/schema.js';
import { at, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const harness = (): Harness => createHarness({ now: at('08:00') });

async function tagOf(response: Response): Promise<TagView> {
  return ((await response.json()) as { tag: TagView }).tag;
}

/** Logs through the tag, which is the only thing a binding actually changes. */
function tap(h: Harness, tagId: string) {
  return h.post('/v1/events', {
    client_event_id: nextClientEventId(),
    tag_id: tagId,
    source: 'nfc',
  });
}

describe('GET /v1/tags', () => {
  it('lists what the seed bound', async () => {
    const h = harness();
    const body = (await (await h.request('/v1/tags')).json()) as TagListResponse;

    expect(body.tags.map((tag) => tag.habit_key).sort()).toEqual(['hydration', 'wind-down']);
    expect(body.tags.every((tag) => tag.active)).toBe(true);
  });
});

describe('which stickers have been written', () => {
  it('reports a tag nobody has ever tapped as never tapped', async () => {
    const h = harness();
    const body = (await (await h.request('/v1/tags')).json()) as TagListResponse;

    expect(body.tags.every((tag) => tag.last_event_at === null)).toBe(true);
  });

  it('learns a sticker works from the sticker working', async () => {
    const h = harness();
    await tap(h, h.tagFor('hydration'));

    const body = (await (await h.request('/v1/tags')).json()) as TagListResponse;
    const hydration = body.tags.find((tag) => tag.habit_key === 'hydration');
    const windDown = body.tags.find((tag) => tag.habit_key === 'wind-down');

    expect(hydration?.last_event_at).toBe(new Date(at('08:00')).toISOString());
    // Only the one that was tapped: this is per sticker, not per account.
    expect(windDown?.last_event_at).toBeNull();
  });

  it('keeps the proof when the sticker is reassigned', async () => {
    const h = harness();
    const tagId = h.tagFor('hydration');
    await tap(h, tagId);

    const tag = await tagOf(await h.post(`/v1/tags/${tagId}/bind`, { habit_key: 'wind-down' }));

    // The chip demonstrably works. What it currently means is a separate
    // question, and rebinding is the one thing that must not require rewriting.
    expect(tag.habit_key).toBe('wind-down');
    expect(tag.last_event_at).toBe(new Date(at('08:00')).toISOString());
  });
});

describe('POST /v1/tags', () => {
  it('mints an id that is ready to write and already works', async () => {
    const h = harness();
    const response = await h.post('/v1/tags', { habit_key: 'hydration', label: 'Desk' });

    expect(response.status).toBe(201);
    const tag = await tagOf(response);
    expect(tag.habit_key).toBe('hydration');
    expect(tag.label).toBe('Desk');

    // The point of minting is that the sticker works the moment it is written.
    expect((await tap(h, tag.tag_id)).status).toBe(201);
  });

  it('carries a per-tag value, so one sticker can be a glass and another a bottle', async () => {
    const h = harness();
    const tag = await tagOf(
      await h.post('/v1/tags', { habit_key: 'hydration', value_override: 250 }),
    );

    await tap(h, tag.tag_id);

    const logged = h.db.select().from(events).all();
    expect(logged).toHaveLength(1);
    expect(logged[0]?.value).toBe(250);
  });

  it('refuses a habit that does not exist', async () => {
    const response = await harness().post('/v1/tags', { habit_key: 'not-a-habit' });
    expect(response.status).toBe(404);
  });

  it('rejects a body with no habit', async () => {
    expect((await harness().post('/v1/tags', {})).status).toBe(400);
  });
});

describe('POST /v1/tags/:id/bind', () => {
  it('reassigns a sticker without rewriting the chip', async () => {
    // The whole reason tags and bindings are separate: a sticker outliving the
    // habit it was bought for is the normal case.
    const h = harness();
    const tagId = h.tagFor('hydration');

    const response = await h.post(`/v1/tags/${tagId}/bind`, { habit_key: 'wind-down' });
    expect(response.status).toBe(200);
    expect((await tagOf(response)).habit_key).toBe('wind-down');

    await tap(h, tagId);
    const logged = h.db.select().from(events).all();
    expect(logged).toHaveLength(1);

    const windDown = (await (await h.request('/v1/tags')).json()) as TagListResponse;
    expect(windDown.tags.filter((tag) => tag.habit_key === 'wind-down')).toHaveLength(2);
  });

  it('adopts an id that was never minted here', async () => {
    // A sticker written by hand, or someone else's tag being adopted. A tag
    // carries no authority, so inventing the row costs nothing.
    const h = harness();
    const response = await h.post('/v1/tags/handwritten1/bind', { habit_key: 'hydration' });

    expect(response.status).toBe(200);
    expect((await tap(h, 'handwritten1')).status).toBe(201);
  });

  it('refuses an id that could never be on a sticker', async () => {
    expect(
      (await harness().post('/v1/tags/NOT VALID!/bind', { habit_key: 'hydration' })).status,
    ).toBe(400);
  });

  it('refuses to bind to a habit that does not exist', async () => {
    const h = harness();
    const response = await h.post(`/v1/tags/${h.tagFor('hydration')}/bind`, {
      habit_key: 'not-a-habit',
    });
    expect(response.status).toBe(404);
  });
});

describe('DELETE /v1/tags/:id/bind', () => {
  it('retires a sticker without erasing where past events came from', async () => {
    const h = harness();
    const tagId = h.tagFor('hydration');
    await tap(h, tagId);

    const response = await h.request(`/v1/tags/${tagId}/bind`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect((await tagOf(response)).active).toBe(false);

    // The event keeps naming the tag it came from.
    expect(h.db.select().from(events).all()[0]?.tagId).toBe(tagId);

    // And the sticker stops meaning anything.
    expect((await tap(h, tagId)).status).toBe(404);
  });

  it('brings a retired sticker back when it is bound again', async () => {
    const h = harness();
    const tagId = h.tagFor('hydration');

    await h.request(`/v1/tags/${tagId}/bind`, { method: 'DELETE' });
    const response = await h.post(`/v1/tags/${tagId}/bind`, { habit_key: 'hydration' });

    expect((await tagOf(response)).active).toBe(true);
    expect((await tap(h, tagId)).status).toBe(201);
  });

  it('reports a sticker this account never knew', async () => {
    const response = await harness().request('/v1/tags/neverseenit/bind', { method: 'DELETE' });
    expect(response.status).toBe(404);
  });
});

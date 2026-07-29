import { Hono } from 'hono';
import { bindTagRequestSchema, tagIdSchema } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import { bindTag, listTags, mintTag, unbindTag } from '../services/tags.js';

export function tagsRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const { user } = c.get('auth');
    return c.json({ tags: listTags(db, user) });
  });

  /** Mints an opaque id already bound, so the response is ready to write. */
  route.post('/', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = bindTagRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const outcome = mintTag(db, user, parsed.data, clock());
    if (!outcome.ok) return c.json({ error: outcome.error }, 404);

    return c.json({ tag: outcome.tag }, 201);
  });

  /**
   * Binding an already-bound tag reassigns it. That is the point of splitting
   * tags from bindings: a sticker outliving the habit it was bought for is the
   * normal case, and rewriting the chip to move it would defeat the design.
   */
  route.post('/:tag_id/bind', async (c) => {
    const tagId = tagIdSchema.safeParse(c.req.param('tag_id'));
    if (!tagId.success) return c.json({ error: 'invalid_tag_id' }, 400);

    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = bindTagRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const outcome = bindTag(db, user, tagId.data, parsed.data, clock());
    if (!outcome.ok) return c.json({ error: outcome.error }, 404);

    return c.json({ tag: outcome.tag });
  });

  route.delete('/:tag_id/bind', (c) => {
    const tagId = tagIdSchema.safeParse(c.req.param('tag_id'));
    if (!tagId.success) return c.json({ error: 'invalid_tag_id' }, 400);

    const { user } = c.get('auth');
    const outcome = unbindTag(db, user, tagId.data);
    if (!outcome.ok) return c.json({ error: outcome.error }, 404);

    return c.json({ tag: outcome.tag });
  });

  return route;
}

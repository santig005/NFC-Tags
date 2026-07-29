/**
 * The web landing — phase 1 with real stickers and no app.
 *
 * Tap the tag, the phone offers the URL, and this is what opens. Two taps
 * rather than one, but it validates the whole loop before a line of Android
 * code exists, and it stays useful afterwards as the fallback when the app is
 * not installed.
 *
 * The one rule that shapes everything here: **`GET /t/:tag_id` does not log.**
 * Browsers prerender from the address bar, link scanners in chat apps fetch
 * whatever URL they are shown, and a refresh re-issues a GET. A GET that
 * mutates would turn any of those into a glass of water nobody drank. The page
 * renders, and the page posts.
 */

import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { logEventRequestSchema } from '@nfc-tags/schemas';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { Clock } from '../clock.js';
import { tagBindings } from '../db/schema.js';
import { issueSession, isSameOrigin, resolveSession, sessionMiddleware } from '../session.js';
import type { SessionEnv } from '../session.js';
import { renderLanding } from '../landing/page.js';
import { logEvent } from '../services/logEvent.js';

const logRequestSchema = z.object({
  client_event_id: z.string().min(8).max(128),
});

/** Mirrors `POST /v1/events`, so an offline queue reads both the same way. */
function statusFor(outcome: string): 200 | 201 | 404 | 422 {
  switch (outcome) {
    case 'applied':
      return 201;
    case 'duplicate':
      return 200;
    case 'unbound':
      return 404;
    default:
      return 422;
  }
}

export function landingRoute(db: Db, clock: Clock) {
  const route = new Hono<SessionEnv>();

  route.use('*', sessionMiddleware(db));

  /**
   * Exchanges a device token for a session cookie. Opened by hand, once, on the
   * phone that will be tapping — this is the whole of onboarding in phase 1.
   *
   * It redirects rather than rendering, so the token stops being the current
   * URL the moment it has been spent.
   */
  route.get('/pair', (c) => {
    const session = resolveSession(db, c.req.query('token'));
    if (!session) return c.html(renderLanding({ kind: 'anonymous' }), 401);

    issueSession(c, c.req.query('token') ?? '');
    return c.redirect('/pair/done', 302);
  });

  route.get('/pair/done', (c) =>
    c.html(renderLanding({ kind: c.get('session') ? 'paired' : 'anonymous' })),
  );

  route.get('/t/:tag_id', (c) => {
    const session = c.get('session');
    if (!session) return c.html(renderLanding({ kind: 'anonymous' }));

    const tagId = c.req.param('tag_id');
    const bound = db
      .select({ id: tagBindings.id })
      .from(tagBindings)
      .where(
        and(
          eq(tagBindings.tagId, tagId),
          eq(tagBindings.userId, session.user.id),
          eq(tagBindings.active, true),
        ),
      )
      .get();

    if (!bound) return c.html(renderLanding({ kind: 'unbound', tagId }), 404);
    return c.html(renderLanding({ kind: 'ready', tagId }));
  });

  route.post('/t/:tag_id/log', async (c) => {
    const session = c.get('session');
    if (!session) return c.json({ error: 'no_session' }, 401);
    if (!isSameOrigin(c)) return c.json({ error: 'cross_origin' }, 403);

    const raw: unknown = await c.req.json().catch(() => null);
    const parsedBody = logRequestSchema.safeParse(raw);
    if (!parsedBody.success) {
      return c.json({ error: 'invalid_request', issues: parsedBody.error.issues }, 400);
    }

    // `nfc` is the truth about where this came from, and it is what arms the
    // debounce: a refresh within the habit's dedupe window is the same tap, and
    // the engine already knows to collapse it.
    const parsed = logEventRequestSchema.safeParse({
      client_event_id: parsedBody.data.client_event_id,
      tag_id: c.req.param('tag_id'),
      source: 'nfc',
    });
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const response = logEvent(
      { db, user: session.user, device: session.device, now: clock() },
      parsed.data,
    );
    return c.json(response, statusFor(response.status));
  });

  return route;
}

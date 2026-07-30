import { Hono } from 'hono';
import {
  eventListQuerySchema,
  logEventBatchRequestSchema,
  logEventRequestSchema,
} from '@nfc-tags/schemas';
import type { LogEventResponse } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import { listEvents } from '../services/listEvents.js';
import { logEvent } from '../services/logEvent.js';
import { voidEvent } from '../services/voidEvent.js';

/**
 * Status codes are chosen so an offline queue can decide retry policy from the
 * class alone: 2xx means recorded (a duplicate already is), 4xx means do not
 * bother sending it again.
 */
function statusFor(outcome: LogEventResponse['status']): 200 | 201 | 404 | 422 {
  switch (outcome) {
    case 'applied':
      return 201;
    case 'duplicate':
      return 200;
    case 'unbound':
      return 404;
    case 'rejected':
      return 422;
  }
}

export function eventsRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.post('/', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = logEventRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user, device } = c.get('auth');
    const response = logEvent({ db, user, device, now: clock() }, parsed.data);
    return c.json(response, statusFor(response.status));
  });

  // Offline queue drain. Each entry is independent: one rejection must not
  // discard the rest of a day's taps.
  route.post('/batch', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = logEventBatchRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user, device } = c.get('auth');
    const now = clock();
    const results = parsed.data.events.map((event) => logEvent({ db, user, device, now }, event));

    return c.json({ results }, 200);
  });

  /**
   * The day's entries, so one of them can be picked out and undone.
   *
   * Registered before the parameterised routes below because `/` is exact and
   * they are not.
   */
  route.get('/', (c) => {
    const parsed = eventListQuerySchema.safeParse({
      date: c.req.query('date'),
      habit: c.req.query('habit'),
    });
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    return c.json(
      listEvents(
        db,
        user,
        { date: parsed.data.date, habitKey: parsed.data.habit },
        clock(),
      ),
      200,
    );
  });

  /**
   * Undo. A `POST` rather than a `DELETE` because the row survives: this
   * reverses an entry's effect on the day, it does not remove it from history.
   *
   * Addressed by `client_event_id` — the key the client generated at the tap —
   * so undoing never depends on having received a reply to the entry itself.
   */
  route.post('/:client_event_id/void', (c) => {
    const { user } = c.get('auth');
    const outcome = voidEvent({ db, user, now: clock() }, c.req.param('client_event_id'));

    if (outcome.status === 'not_found') {
      return c.json({ error: 'not_found' }, 404);
    }

    return c.json(outcome.response, 200);
  });

  return route;
}

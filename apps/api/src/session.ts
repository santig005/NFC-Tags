/**
 * Browser session for the web landing.
 *
 * The tag carries an opaque id and nothing else, so tapping it proves nothing
 * about who tapped. Authority still comes from the device — here it is a cookie
 * the browser holds rather than a header the app sends, but it is the same
 * device token behind it and the same revocation story.
 *
 * The cookie is `HttpOnly` so no script can read it, and `SameSite=Lax` so it
 * rides a top-level navigation from the tag but is never attached to a
 * cross-site POST. That is what makes the logging request safe to accept.
 */

import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { Db } from './db/client.js';
import type { DeviceRow, UserRow } from './db/schema.js';
import { devices, users } from './db/schema.js';
import { hashToken } from './ids.js';

export const SESSION_COOKIE = 'nfc_session';

/** Long-lived on purpose: re-pairing every week would defeat the point. */
const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export interface SessionEnv {
  Variables: {
    session: { user: UserRow; device: DeviceRow } | null;
  };
}

export interface Session {
  user: UserRow;
  device: DeviceRow;
}

export function resolveSession(db: Db, token: string | undefined): Session | null {
  if (!token) return null;

  const device = db
    .select()
    .from(devices)
    .where(eq(devices.tokenHash, hashToken(token)))
    .get();
  if (!device) return null;

  const user = db.select().from(users).where(eq(users.id, device.userId)).get();
  return user ? { user, device } : null;
}

/**
 * Reads the session if there is one and continues either way. The landing has
 * something to say to an anonymous visitor — "whose tag is this?" — so an
 * absent session is a page to render, not a 401.
 */
export function sessionMiddleware(db: Db) {
  return createMiddleware<SessionEnv>(async (c, next) => {
    c.set('session', resolveSession(db, getCookie(c, SESSION_COOKIE)));
    await next();
  });
}

export function issueSession(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
    // Omitted over plain HTTP so the flow still works against a local dev
    // server; anything deployed terminates TLS and gets the flag.
    secure: isSecureRequest(c),
  });
}

function isSecureRequest(c: Context): boolean {
  const forwarded = c.req.header('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0]?.trim() === 'https';
  return new URL(c.req.url).protocol === 'https:';
}

/**
 * Rejects a cross-origin write.
 *
 * `SameSite=Lax` already keeps the cookie off a cross-site POST, which is the
 * real defence. This is the belt to that pair of braces, and it costs one
 * header comparison: a browser always sends `Origin` on a POST, so a mismatch
 * is a forgery rather than a quirk.
 */
export function isSameOrigin(c: Context): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;

  try {
    return new URL(origin).host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

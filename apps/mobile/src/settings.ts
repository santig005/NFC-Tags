/**
 * Where the app is pointed, and what proves it is allowed to be there.
 *
 * Both are typed in by hand rather than baked into the build, and that is a
 * deliberate trade. The server is a laptop on DHCP: its address changes on the
 * router's whim, and rebuilding an APK to chase an IP is a miserable way to find
 * that out. The token is a secret, and a secret compiled into a bundle is a
 * secret in the build output.
 *
 * So they live in the app's own database — the private sandbox, same place as
 * the queue — and the setup screen is the only writer.
 */

import type { SqlDatabase } from './sql';
import { SETTINGS_TABLE } from './migrations';

export interface Settings {
  /** Origin only, no path. `http://192.168.1.10:8787`. */
  baseUrl: string;
  /** A device token from `pnpm seed` or `pnpm pair`. */
  token: string;
}

const KEYS = { baseUrl: 'base_url', token: 'token' } as const;

export async function readSettings(db: SqlDatabase): Promise<Settings | null> {
  const rows = await db.all<{ key: string; value: string }>(
    `SELECT key, value FROM ${SETTINGS_TABLE}`,
  );
  const map = new Map(rows.map((row) => [row.key, row.value]));

  const baseUrl = map.get(KEYS.baseUrl);
  const token = map.get(KEYS.token);

  // Half-configured is not configured: an API client with a base URL and no
  // token would fail every request with a 401 that looks like a server problem.
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

export async function writeSettings(db: SqlDatabase, settings: Settings): Promise<void> {
  for (const [key, value] of [
    [KEYS.baseUrl, normaliseBaseUrl(settings.baseUrl)],
    [KEYS.token, settings.token.trim()],
  ] as const) {
    await db.run(
      `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }
}

/**
 * Trailing slashes and a pasted path are the two ways this gets typed wrong on a
 * phone keyboard, and both produce a 404 that reads like the server being down.
 */
export function normaliseBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  try {
    const url = new URL(trimmed);
    return url.origin;
  } catch {
    // Not parseable as a URL — hand it back as typed so the error the user sees
    // is about what they entered rather than about a silent rewrite of it.
    return trimmed;
  }
}

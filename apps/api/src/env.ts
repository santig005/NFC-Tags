import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Resolved against this module rather than the working directory, so it is found
 * whether the entry point is `src/` under tsx or `dist/` under node, and whether
 * the command was run from the package or through a filter from the root.
 */
const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));

/**
 * Loads `.env` into the process environment.
 *
 * Without this the file is decorative: nothing else reads it, so every value
 * falls back to the defaults below. That failure is quiet and expensive — a seed
 * run with the default `PUBLIC_URL` writes `localhost` into a sticker, and a
 * phone tapping it resolves `localhost` to itself. The stickers have to be
 * rewritten to fix it, because the host is part of what is stored on the chip.
 *
 * A real environment variable always wins, matching how `node --env-file`
 * behaves: a file on disk must never override what the shell or the host
 * explicitly set.
 */
function loadEnvFile(): void {
  // Absent is normal: production sets real environment variables instead.
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** SQLite file path today; a Postgres URL once the engine moves. */
  DATABASE_URL: z.string().default('./data/nfc-tags.db'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  /**
   * The origin a phone reaches this server on. Only used to print URLs that can
   * be written to a sticker or opened by hand — nothing routes off it, so a
   * wrong value costs a re-run of the seed rather than broken requests.
   */
  PUBLIC_URL: z.url().default('http://localhost:8787'),
  /** Every tick is idempotent, so this only trades latency against work. */
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  SCHEDULER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /**
   * `console` records what would have been sent, which is the right default for
   * development and for anyone running this without push credentials.
   */
  PUSH_TRANSPORT: z.enum(['console', 'expo']).default('console'),
  /** Only needed when the Expo project has Enhanced Security enabled. */
  EXPO_ACCESS_TOKEN: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source?: NodeJS.ProcessEnv): Env {
  // Only when reading the real environment: a caller passing an explicit source
  // — a test — is describing the whole world it wants, and a file on disk
  // leaking into that would make the test depend on the machine.
  if (source === undefined) loadEnvFile();

  const parsed = envSchema.safeParse(source ?? process.env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid environment:\n  ${detail.join('\n  ')}`);
  }
  return parsed.data;
}

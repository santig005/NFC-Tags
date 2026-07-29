import { z } from 'zod';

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

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid environment:\n  ${detail.join('\n  ')}`);
  }
  return parsed.data;
}

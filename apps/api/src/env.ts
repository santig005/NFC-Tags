import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** SQLite file path today; a Postgres URL once the engine moves. */
  DATABASE_URL: z.string().default('./data/nfc-tags.db'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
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

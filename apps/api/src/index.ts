import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { loadEnv } from './env.js';
import { runSchedulerTick } from './services/scheduler.js';

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
runMigrations(db);

serve({ fetch: createApp(db).fetch, port: env.PORT }, (info: { port: number }) => {
  console.log(`nfc-tags api listening on http://localhost:${info.port}`);
});

if (env.SCHEDULER_ENABLED) {
  const intervalMs = env.SCHEDULER_INTERVAL_SECONDS * 1000;
  console.log(`scheduler ticking every ${env.SCHEDULER_INTERVAL_SECONDS}s`);

  // Ticks are idempotent: a missed one costs nothing and a repeated one is a
  // no-op, so this needs no locking or catch-up logic.
  setInterval(() => {
    runSchedulerTick(db, { now: Date.now() }).catch((error: unknown) => {
      console.error('scheduler tick failed', error);
    });
  }, intervalMs).unref();
}

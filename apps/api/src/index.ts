import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { loadEnv } from './env.js';

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
runMigrations(db);

serve({ fetch: createApp(db).fetch, port: env.PORT }, (info: { port: number }) => {
  console.log(`nfc-tags api listening on http://localhost:${info.port}`);
});

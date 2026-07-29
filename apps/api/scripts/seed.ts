/**
 * Creates an account from a profile file.
 *
 *   pnpm --filter @nfc-tags/api seed profiles/example.json
 *
 * Prints the device token once — it is stored only as a hash — along with the
 * tag ids to write onto stickers.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { profileSchema } from '@nfc-tags/schemas';
import { createDb, runMigrations } from '../src/db/client.js';
import { loadEnv } from '../src/env.js';
import { seedProfile } from '../src/services/seedProfile.js';

const [, , profilePath, deviceLabel] = process.argv;

if (!profilePath) {
  console.error('Usage: seed <path-to-profile.json> [device label]');
  process.exit(1);
}

const raw: unknown = JSON.parse(readFileSync(resolve(profilePath), 'utf8'));
const parsed = profileSchema.safeParse(raw);

if (!parsed.success) {
  console.error(`${profilePath} is not a valid profile:\n`);
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  process.exit(1);
}

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
runMigrations(db);

const result = seedProfile(db, parsed.data, {
  ...(deviceLabel ? { deviceLabel } : {}),
});

console.log(`\nAccount created from ${profilePath}`);
console.log(`  user:     ${result.userId}`);
console.log(`  timezone: ${parsed.data.timezone}`);
console.log(`  habits:   ${parsed.data.habits.map((habit) => habit.key).join(', ')}`);

console.log('\nWrite one of these to each sticker, as a single NDEF URI record:');
for (const tag of result.tags) {
  console.log(`  ${tag.habitKey.padEnd(16)} ${env.PUBLIC_URL}/t/${tag.tagId}`);
}

console.log('\nDevice token — shown once, store it now:');
console.log(`  ${result.deviceToken}`);

// Pairing is the whole of onboarding in phase 1: the browser needs a session
// before a tap can mean anything, and this is the only time the token is known.
console.log('\nOpen this once on the phone that will be tapping, then tap a sticker:');
console.log(`  ${env.PUBLIC_URL}/pair?token=${result.deviceToken}\n`);

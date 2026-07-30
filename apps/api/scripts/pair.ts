/**
 * Issues a device token for an account that already exists.
 *
 *   pnpm --filter @nfc-tags/api pair "My phone"
 *
 * The gap this closes: a device token is stored only as a hash and printed once,
 * so losing it locks you out of your own account. `POST /v1/devices` can mint a
 * replacement, but it authenticates with an existing device — which is no help
 * when the lost token was the only one. The seed is no help either: it always
 * creates a *new* user, so re-running it abandons every event already recorded.
 *
 * Run on the machine holding the database, this is the way back in. It is also
 * the local stand-in for what a federated login would eventually do: prove who
 * you are by some other means, then mint a token.
 */

import { eq } from 'drizzle-orm';
import { createDb, runMigrations } from '../src/db/client.js';
import { devices, habits, users } from '../src/db/schema.js';
import { loadEnv } from '../src/env.js';
import { registerDevice, listDevices } from '../src/services/devices.js';

const [, , label = 'Paired device', requestedUserId] = process.argv;

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
runMigrations(db);

const accounts = db.select().from(users).orderBy(users.createdAt).all();

if (accounts.length === 0) {
  console.error('No accounts in this database. Run the seed first:');
  console.error('  pnpm seed ../../profiles/mine.json "My phone"');
  process.exit(1);
}

// Ambiguity is refused rather than guessed at: minting a token against the wrong
// account would look like it worked and then show somebody else's day.
const account = requestedUserId
  ? accounts.find((candidate) => candidate.id === requestedUserId)
  : accounts.length === 1
    ? accounts[0]
    : undefined;

if (!account) {
  if (requestedUserId) {
    console.error(`No account with id ${requestedUserId}. Known accounts:`);
  } else {
    console.error('This database holds more than one account. Pass the one you mean:');
    console.error(`  pnpm pair "${label}" <user-id>\n`);
  }
  for (const candidate of accounts) {
    const keys = db
      .select({ key: habits.key })
      .from(habits)
      .where(eq(habits.userId, candidate.id))
      .all()
      .map((row) => row.key);
    console.error(`  ${candidate.id}  ${candidate.timezone}  (${keys.join(', ') || 'no habits'})`);
  }
  process.exit(1);
}

const existing = listDevices(db, account);
const { token } = registerDevice(
  db,
  account,
  { platform: 'android', label },
  Date.now(),
);

console.log(`\nNew device token for ${account.id} (${account.timezone})`);
console.log(`  label: ${label}`);

if (existing.length > 0) {
  // Shown because the old ones still work: this adds a way in, it does not close
  // any. Revoking is deliberately a separate act.
  console.log(`\nThis account already had ${existing.length} device(s), still valid:`);
  for (const device of existing) {
    const seen = device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : 'never used';
    console.log(`  ${device.label.padEnd(20)} ${device.platform.padEnd(8)} last seen ${seen}`);
  }
}

console.log('\nDevice token — shown once, store it now:');
console.log(`  ${token}`);

console.log('\nOpen this once on the phone that will be tapping:');
console.log(`  ${env.PUBLIC_URL}/pair?token=${token}\n`);

// A token nobody wrote down is the problem this script exists to solve, so it
// says so rather than assuming the lesson landed.
console.log('Store the link somewhere durable. It cannot be printed again.\n');

db.$client.close();

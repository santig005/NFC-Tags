/**
 * The one architectural rule that has to be mechanical.
 *
 * `docs/retiring-the-server.md` §1: **the server must not import
 * `packages/core`.** A server that understands what it stores will eventually
 * compute something, and the moment it computes something there are two
 * opinions again — which is the entire failure this project is unwinding.
 *
 * It cannot be a plain "must be zero" check yet, because the deletion has not
 * happened and there are still dozens of legitimate call sites. So it is a
 * ratchet: the count may fall and may never rise. That enforces the direction
 * of travel today rather than only on the day the last one goes.
 *
 * When the count reaches zero, do not lower `BUDGET` again — delete
 * `@nfc-tags/core` from `apps/api/package.json` instead. The build already
 * fails on an undeclared import (see `docs/status.md` §5: the build empties
 * `paths` and resolves through `node_modules`), so at that point the rule
 * enforces itself and this file can go too.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Lower this whenever the count drops. Never raise it. */
const BUDGET = 19;

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const TARGET = join(ROOT, 'apps', 'api', 'src');
const FORBIDDEN = /from\s+['"]@nfc-tags\/core/;

function walk(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else if (/\.tsx?$/.test(entry)) found.push(path);
  }
  return found;
}

const offenders = walk(TARGET)
  .filter((path) => FORBIDDEN.test(readFileSync(path, 'utf8')))
  .map((path) => relative(ROOT, path).split('\\').join('/'))
  .sort();

const count = offenders.length;

if (count > BUDGET) {
  console.error(
    `\napps/api imports @nfc-tags/core in ${count} files, and the budget is ${BUDGET}.\n\n` +
      'The server is being retired and must not gain new domain knowledge.\n' +
      'See docs/retiring-the-server.md §1.\n',
  );
  for (const path of offenders) console.error(`  ${path}`);
  process.exit(1);
}

if (count < BUDGET) {
  console.error(
    `\napps/api now imports @nfc-tags/core in ${count} files, below the budget of ${BUDGET}.\n` +
      `Lower BUDGET to ${count} in scripts/check-boundaries.mjs so it cannot creep back.\n`,
  );
  process.exit(1);
}

console.log(`boundaries: apps/api imports @nfc-tags/core in ${count} files (budget ${BUDGET}).`);

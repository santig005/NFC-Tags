/**
 * Emits `profile.schema.json` from the zod definition.
 *
 * The generated file is committed so editors can validate `profiles/*.json`
 * with no toolchain installed. Regenerate with `pnpm emit:json-schema`.
 */

import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { profileSchema } from '../src/profile.js';

const OUTPUT = new URL('../profile.schema.json', import.meta.url);

// `io: 'input'` describes what a hand-written profile may contain, so fields
// with defaults stay optional. `unrepresentable: 'any'` lets cross-field
// refinements (duplicate keys, unknown habit references) fall through — they
// have no JSON Schema equivalent and are enforced by zod at load time.
const jsonSchema = z.toJSONSchema(profileSchema, {
  target: 'draft-7',
  io: 'input',
  unrepresentable: 'any',
});

const document = {
  $id: 'https://github.com/nfc-tags/profile.schema.json',
  title: 'NFC Tags profile',
  description: 'Declarative account seed: timezone, day boundary, habits and tag bindings.',
  ...jsonSchema,
};

writeFileSync(OUTPUT, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
console.log(`Wrote ${OUTPUT.pathname}`);

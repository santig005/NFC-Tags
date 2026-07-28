import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** URL-safe, unambiguous alphabet: no look-alike characters to mistype. */
const TAG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const TAG_ID_LENGTH = 12;

export function newId(): string {
  return randomUUID();
}

/**
 * Opaque tag identifier. Not a secret and not guessable-by-accident: it is
 * printed on a sticker anyone can read, so security comes from the device
 * token, never from this value.
 */
export function newTagId(): string {
  const bytes = randomBytes(TAG_ID_LENGTH);
  let id = '';
  for (const byte of bytes) {
    id += TAG_ALPHABET[byte % TAG_ALPHABET.length];
  }
  return id;
}

/** Shown once at device registration and never recoverable afterwards. */
export function newDeviceToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

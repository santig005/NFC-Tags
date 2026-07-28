/**
 * Primitive value shapes reused across profiles and API payloads.
 *
 * These mirror the conventions the engine relies on: wall-clock strings are
 * meaningless without a timezone, and every identifier a user can choose is a
 * lowercase slug so it stays safe in URLs and automations.
 */

import { z } from 'zod';

/** `HH:MM` in 24-hour form. `24:00` is accepted and means end of day. */
export const localTimeSchema = z
  .string()
  .regex(/^(?:(?:[01]?\d|2[0-3]):[0-5]\d|24:00)$/, 'Expected HH:MM (24:00 allowed for end of day)');

export const localDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

export const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Expected a lowercase kebab-case slug');

/** Opaque tag identifier. Never a secret — see the security notes in the design. */
export const tagIdSchema = z
  .string()
  .min(6)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Expected a URL-safe identifier');

export function isSupportedTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z
  .string()
  .refine(isSupportedTimeZone, 'Unknown IANA time zone (for example "America/Bogota")');

/** ISO weekday, 1 = Monday … 7 = Sunday. Literal union so it matches the engine. */
export const weekdaySchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
]);

export const quietHoursSchema = z.object({
  from: localTimeSchema,
  to: localTimeSchema,
});

/** ISO 8601 with an explicit offset — a bare local timestamp is ambiguous. */
export const isoDateTimeSchema = z.iso.datetime({ offset: true });

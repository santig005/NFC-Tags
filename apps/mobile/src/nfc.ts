/**
 * The one file that knows a radio exists.
 *
 * Everything about *what* goes on a chip is in `ndef.ts`, pure and tested. This
 * is the seam: a session opened, a message written, a message read back, a
 * session closed — with the failure modes named rather than surfaced as whatever
 * the library happened to throw.
 *
 * Two things here are load-bearing and not obvious.
 *
 * **A write confirms itself in the same hold.** `requestTechnology` keeps the
 * chip connected until `cancelTechnologyRequest`, so writing and then reading
 * back is one contact rather than two. That matters because the alternative —
 * "now tap it again to check" — is a step people skip, and skipping it is
 * exactly how a wrongly written sticker gets discovered weeks later by a tap
 * that does nothing.
 *
 * **A reader session outranks tag dispatch.** While `requestTechnology` is
 * active, Android delivers the chip to this app instead of matching intent
 * filters, so writing a sticker cannot also fire `TapActivity` and log a
 * phantom entry against the habit being bound. Which is why every path through
 * here cancels in a `finally`: a session left open would keep swallowing taps
 * long after the screen was closed.
 */

import * as Application from 'expo-application';
import Constants from 'expo-constants';
import NfcManager, { Ndef, NfcTech } from 'react-native-nfc-manager';
import type { NdefRecord } from './ndef';
import { stickerMessage, toEncodable } from './ndef';

/** Why a chip operation did not happen, in terms a screen can put on the page. */
export type NfcFailure =
  /** The phone has no NFC at all. Nothing to offer, and nothing to retry. */
  | { kind: 'unsupported' }
  /** NFC is switched off in system settings. Recoverable by the person. */
  | { kind: 'disabled' }
  /** The chip left the field, or nothing was ever presented. */
  | { kind: 'cancelled' }
  /** The chip is there but refuses the write — locked, or too small. */
  | { kind: 'not-writable'; detail: string }
  | { kind: 'failed'; detail: string };

export type NfcResult<T> = { ok: true; value: T } | { ok: false; failure: NfcFailure };

/**
 * This build's own package name, which is what the AAR has to carry.
 *
 * Read from the running application rather than typed anywhere, so a change of
 * identifier writes correct stickers by itself. `expo-application` costs nothing
 * new on the startup path being measured: `expo-notifications` already depends
 * on it, so the module is autolinked and initialised either way.
 */
export function applicationId(): string {
  return Application.applicationId ?? '';
}

/**
 * The origins this build's intent filters actually match.
 *
 * Read from the config the manifest was generated from, so the check a written
 * sticker is held to is the same list Android will be matching against. Judging
 * a chip against the origin typed into Settings instead would be circular — it
 * would pass a sticker that no filter in this APK will ever claim, which is
 * precisely the failure the read-back exists to catch.
 */
export function claimedOrigins(): string[] {
  const extra = Constants.expoConfig?.extra as { tapOrigins?: unknown } | undefined;
  const origins = extra?.tapOrigins;
  if (!Array.isArray(origins)) return [];
  return origins.filter((origin): origin is string => typeof origin === 'string');
}

let started: Promise<boolean> | null = null;

/**
 * Brings the manager up once per process.
 *
 * Cached rather than guarded by a boolean because two screens can ask in the
 * same tick, and `NfcManager.start()` twice is the kind of thing that works on
 * one device and not on another.
 */
export function ensureStarted(): Promise<boolean> {
  if (started === null) {
    started = (async () => {
      if (!(await NfcManager.isSupported())) return false;
      await NfcManager.start();
      return true;
    })().catch(() => false);
  }
  return started;
}

/** Whether a chip can be read right now, and if not, which of the two reasons. */
export async function nfcState(): Promise<'ready' | 'disabled' | 'unsupported'> {
  if (!(await ensureStarted())) return 'unsupported';
  try {
    return (await NfcManager.isEnabled()) ? 'ready' : 'disabled';
  } catch {
    return 'unsupported';
  }
}

/** Sends the person to the system screen where NFC is switched on. */
export async function openNfcSettings(): Promise<void> {
  try {
    await NfcManager.goToNfcSetting();
  } catch {
    // Nothing to recover: the screen already tells them where to go by hand.
  }
}

/** What came off a chip. Empty `records` is a blank chip, not a failure. */
export interface ChipRead {
  records: NdefRecord[];
  /** The chip's own hardware id, when the platform reports one. */
  uid: string | null;
}

/** Holds a chip and reports what is on it. Writes nothing. */
export async function readChip(): Promise<NfcResult<ChipRead>> {
  return inSession(async () => {
    const tag = await NfcManager.getTag();
    return {
      records: normalise(tag?.ndefMessage),
      uid: tag?.id ?? null,
    };
  });
}

/**
 * Writes the two records. It does not read them back, and that is the finding.
 *
 * It used to verify in the same hold, which is the arrangement this whole screen
 * was designed around — "hold it once, and it tells you it worked". On hardware
 * that read came back **empty on a chip that had just been written correctly**:
 * the same chip, read seconds later in a fresh session, showed both records in
 * the right order. So the read-back was not reporting the chip, it was reporting
 * something stale, and the screen then refused to save a binding for a sticker
 * that was in fact perfect.
 *
 * A check that says "blank" about a chip you are holding, which is demonstrably
 * not blank, is worse than no check: it is the failure mode the whole screen
 * exists to prevent, arriving from the mechanism meant to prevent it. So it is
 * gone, and verification is a second hold using the read path — which works,
 * and which was always going to be the honest test anyway.
 *
 * What is left is still meaningful. `writeNdefMessage` rejects when the write
 * fails, so this resolving means the records are on the chip; and the records
 * are ones we built, so the caller already knows exactly what they are.
 */
export async function writeSticker(url: string): Promise<NfcResult<void>> {
  const records = stickerMessage(url, applicationId());

  return inSession(async () => {
    // Converted, not cast. The encoder does `stringToBytes(record.type)` and so
    // needs a String; ours is bytes, because bytes are what comes off a chip.
    // A cast here compiled fine and failed on the first real write.
    const bytes = Ndef.encodeMessage(
      toEncodable(records) as unknown as Parameters<typeof Ndef.encodeMessage>[0],
    );
    if (!bytes) throw new Error('The records could not be encoded.');

    await NfcManager.ndefHandler.writeNdefMessage(bytes);
  });
}

/**
 * Closes whatever session is open, from outside it.
 *
 * `requestTechnology` does not resolve until a chip arrives, so a screen that
 * gives up waiting cannot simply stop awaiting: the session stays open, goes on
 * taking chips away from the tag dispatcher, and every sticker tapped afterwards
 * silently fails to log until the app is restarted. Backing out of the reader has
 * to actually cancel it, which is what this is for.
 *
 * Cancelling makes the pending `requestTechnology` reject, so the operation ends
 * as `cancelled` — which is exactly what happened.
 */
export async function cancelSession(): Promise<void> {
  await NfcManager.cancelTechnologyRequest().catch(() => undefined);
}

/**
 * Opens a session, runs one operation, and always closes it.
 *
 * The `finally` is not tidiness, for the reason above.
 */
async function inSession<T>(operation: () => Promise<T>): Promise<NfcResult<T>> {
  if (!(await ensureStarted())) return { ok: false, failure: { kind: 'unsupported' } };

  try {
    if (!(await NfcManager.isEnabled())) {
      return { ok: false, failure: { kind: 'disabled' } };
    }
  } catch {
    return { ok: false, failure: { kind: 'unsupported' } };
  }

  try {
    await NfcManager.requestTechnology(NfcTech.Ndef);
    return { ok: true, value: await operation() };
  } catch (cause) {
    return { ok: false, failure: classify(cause) };
  } finally {
    // `throwOnError: false` is the default and the right one here: a cancel that
    // fails must not replace the real outcome with its own.
    await NfcManager.cancelTechnologyRequest().catch(() => undefined);
  }
}

/**
 * The library reports everything as an `Error` with a message, so the shape of
 * the message is all there is to go on. Kept narrow: anything unrecognised stays
 * `failed` with its own text, because a wrong guess about *why* is worse on
 * screen than an honest quotation of what went wrong.
 */
function classify(cause: unknown): NfcFailure {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const lowered = detail.toLowerCase();

  if (lowered.includes('cancel')) return { kind: 'cancelled' };
  if (lowered.includes('tag was lost') || lowered.includes('connection lost')) {
    return { kind: 'cancelled' };
  }
  if (
    lowered.includes('read-only') ||
    lowered.includes('read only') ||
    lowered.includes('not enough space') ||
    lowered.includes('capacity')
  ) {
    return { kind: 'not-writable', detail };
  }

  return { kind: 'failed', detail: detail.trim() === '' ? 'The chip did not respond.' : detail };
}

/**
 * The library's record shape, narrowed to ours.
 *
 * `type` comes back as bytes off a real chip but the typings allow a string, and
 * `id` is optional. Both are normalised here so `ndef.ts` — which is pure and
 * has no idea a library exists — only ever sees one shape.
 */
function normalise(records: unknown): NdefRecord[] {
  if (!Array.isArray(records)) return [];

  return records.map(
    (record: { tnf?: number; type?: unknown; id?: unknown; payload?: unknown }) => ({
      tnf: typeof record.tnf === 'number' ? record.tnf : 0,
      type: toBytes(record.type),
      id: toBytes(record.id),
      payload: toBytes(record.payload),
    }),
  );
}

function toBytes(value: unknown): number[] {
  if (Array.isArray(value)) return value.map((byte) => Number(byte) & 0xff);
  if (typeof value === 'string') {
    const bytes: number[] = [];
    for (let index = 0; index < value.length; index += 1) {
      bytes.push(value.charCodeAt(index) & 0xff);
    }
    return bytes;
  }
  return [];
}

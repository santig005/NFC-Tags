/**
 * What goes on a chip, as bytes, with nothing platform-shaped in it.
 *
 * `research.md` §3 settled the format by measuring the dispatcher: a working
 * sticker carries a URI record and an Android Application Record, **URI first,
 * AAR last**, and the AAR is what narrows Android's candidate activities to one
 * so the tap lands in `TapActivity` with no chooser. Getting either the order or
 * a prefix byte wrong produces a chip that reads back fine in a third-party app
 * and does nothing when tapped — the failure this whole screen exists to close.
 *
 * So the encoding lives here, pure, where it can be tested against the byte
 * sequences themselves rather than against a phone. `nfc.ts` is the only file
 * that knows a radio exists, and it hands these records straight to the library.
 */

/**
 * The NFC Forum URI abbreviation table. The first payload byte of a URI record
 * is an index into it, and the rest of the payload is what remains of the URL.
 *
 * Written out in full rather than trimmed to the two entries this app writes,
 * because the *read* path meets chips this app did not write — a sticker
 * someone made in NFC Tools, a promotional tag picked up somewhere — and saying
 * "https://example.com" beats saying "example.com".
 */
const URI_PREFIXES = [
  '',
  'http://www.',
  'https://www.',
  'http://',
  'https://',
  'tel:',
  'mailto:',
  'ftp://anonymous:anonymous@',
  'ftp://ftp.',
  'ftps://',
  'sftp://',
  'smb://',
  'nfs://',
  'ftp://',
  'dav://',
  'news:',
  'telnet://',
  'imap:',
  'rtsp://',
  'urn:',
  'pop:',
  'sip:',
  'sips:',
  'tftp:',
  'btspp://',
  'btl2cap://',
  'btgoep://',
  'tcpobex://',
  'irdaobex://',
  'file://',
  'urn:epc:id:',
  'urn:epc:tag:',
  'urn:epc:pat:',
  'urn:epc:raw:',
  'urn:epc:',
  'urn:nfc:',
] as const;

export const TNF_WELL_KNOWN = 0x01;
export const TNF_EXTERNAL = 0x04;

/** `U`. The well-known type of a URI record. */
const RTD_URI = 0x55;

/** The external type Android reserves for an Application Record. */
export const AAR_TYPE = 'android.com:pkg';

/**
 * One record, in the shape `react-native-nfc-manager` both accepts and returns.
 *
 * `type` is bytes rather than a string because that is what comes back off a
 * chip, and normalising it on the way in would mean the read path and the write
 * path no longer speak the same language.
 */
export interface NdefRecord {
  tnf: number;
  type: number[];
  id: number[];
  payload: number[];
}

/**
 * The two records, in the order that decides whether a tap reaches this app.
 *
 * Android reads the records in order and an AAR placed *first* launches the
 * app's launcher activity instead of the one holding the intent filter — which
 * looks like success (the app opens) and silently loses the tap. The order is
 * the single most breakable thing here, so it is one function with one test
 * rather than a step in a checklist.
 */
export function stickerMessage(url: string, applicationId: string): NdefRecord[] {
  return [uriRecord(url), applicationRecord(applicationId)];
}

export function uriRecord(url: string): NdefRecord {
  // Longest prefix wins: `http://www.x` must not be encoded as `http://` plus
  // `www.x`, because a reader that re-expands it would still be right but the
  // payload would be needlessly long on a chip with 504 bytes to spend.
  let bestIndex = 0;
  let bestLength = 0;
  for (let index = 1; index < URI_PREFIXES.length; index += 1) {
    const prefix = URI_PREFIXES[index] as string;
    if (url.startsWith(prefix) && prefix.length > bestLength) {
      bestIndex = index;
      bestLength = prefix.length;
    }
  }

  return {
    tnf: TNF_WELL_KNOWN,
    type: [RTD_URI],
    id: [],
    payload: [bestIndex, ...utf8Encode(url.slice(bestLength))],
  };
}

/**
 * The Android Application Record.
 *
 * The payload is the app's own `applicationId`, which `nfc.ts` reads at runtime
 * rather than accepting as a typed string: a sticker written against a package
 * name somebody typed is wrong the moment the identifier changes, and it is
 * wrong silently.
 */
export function applicationRecord(applicationId: string): NdefRecord {
  return {
    tnf: TNF_EXTERNAL,
    type: utf8Encode(AAR_TYPE),
    id: [],
    payload: utf8Encode(applicationId),
  };
}

/**
 * The same records, in the shape the library's encoder actually wants.
 *
 * Its `encodeMessage` does `util.stringToBytes(record.type)` — it assumes
 * `type` is a **String**, because its own `Ndef.record` converts an array to one
 * on the way in and keeps it that way so records are easier to compare. Ours is
 * bytes, which is what comes *off* a chip, and that asymmetry is why reading
 * worked on hardware and writing failed with "undefined is not a function":
 * `stringToBytes` reached for `.charCodeAt` on an array.
 *
 * So the conversion is real work rather than a cast, and it lives here where a
 * test can run our records through the library's own encoder. The cast it
 * replaces is what hid the mismatch from the compiler in the first place.
 */
export interface EncodableRecord {
  tnf: number;
  /** US-ASCII by NDEF specification, which is what makes this lossless. */
  type: string;
  id: number[];
  payload: number[];
}

export function toEncodable(records: readonly NdefRecord[]): EncodableRecord[] {
  return records.map((record) => ({
    tnf: record.tnf,
    type: utf8Decode(record.type),
    id: [...record.id],
    payload: [...record.payload],
  }));
}

/** What a chip turned out to be carrying. Every field is "or nothing". */
export interface StickerContents {
  /** The first URI record's URL, expanded back through the prefix table. */
  url: string | null;
  /** The AAR's payload — which app this chip dispatches to. */
  applicationId: string | null;
  /** The id in the URL's `/t/<id>` path, when there is one. */
  tagId: string | null;
  /** Records that are neither of the two above. Reported, never discarded. */
  otherRecords: number;
  /** Total records found, so "empty chip" and "one odd record" differ. */
  records: number;
}

/**
 * Reads a chip back into the three facts worth showing.
 *
 * Deliberately tolerant: a chip written by hand in NFC Tools, a chip with the
 * records in the wrong order, a chip with a stray text record — all of them
 * describe themselves here rather than failing to parse. Whether what it found
 * is *correct* is a separate judgement, made by `stickerVerdict`, because "this
 * is what is on it" and "this will work" are different sentences and the screen
 * shows both.
 */
export function readSticker(records: readonly NdefRecord[]): StickerContents {
  let url: string | null = null;
  let applicationId: string | null = null;
  let otherRecords = 0;

  for (const record of records) {
    if (record.tnf === TNF_WELL_KNOWN && sameBytes(record.type, [RTD_URI])) {
      if (url === null) url = decodeUri(record.payload);
      else otherRecords += 1;
      continue;
    }

    if (record.tnf === TNF_EXTERNAL && utf8Decode(record.type) === AAR_TYPE) {
      if (applicationId === null) applicationId = utf8Decode(record.payload);
      else otherRecords += 1;
      continue;
    }

    otherRecords += 1;
  }

  return {
    url,
    applicationId,
    tagId: url === null ? null : tagIdFrom(url),
    otherRecords,
    records: records.length,
  };
}

/**
 * Whether this chip will actually dispatch, and if not, which half is wrong.
 *
 * The states are separated because they need different actions from a person: a
 * chip with the right URL and no AAR is one rewrite away from working, a chip
 * pointing at another origin needs the origin setting looked at first, and a
 * chip whose records are in the wrong order looks perfect in every reader app
 * and is the one that fails in the field.
 */
export type StickerVerdict =
  /** Both records present, in order, addressed here. Tapping it works. */
  | { kind: 'ready'; tagId: string }
  /** Nothing on it at all. A new chip out of the packet. */
  | { kind: 'blank' }
  /** A URL this app claims, but no AAR — so the tap goes to a chooser. */
  | { kind: 'no-app-record'; tagId: string }
  /** Both records, wrong order. Opens the app's icon instead of the tap. */
  | { kind: 'wrong-order'; tagId: string }
  /** Addressed to a different app. */
  | { kind: 'other-app'; applicationId: string }
  /** A URL, but not one this app's intent filter matches. */
  | { kind: 'other-origin'; url: string }
  /** Something else entirely — a text record, a business card. */
  | { kind: 'not-ours' };

/**
 * `origins` and `applicationId` are what *this build* answers to — the intent
 * filters in its own manifest and its own package name, both read from the
 * running app rather than passed as constants. A chip is judged against the
 * phone in your hand instead of against a document.
 *
 * A list rather than one origin, because a build may claim several so that
 * stickers written before a domain was adopted go on dispatching. A chip
 * matching any of them will be delivered to this app.
 */
export function stickerVerdict(
  records: readonly NdefRecord[],
  origins: readonly string[],
  applicationId: string,
): StickerVerdict {
  const contents = readSticker(records);

  if (contents.records === 0) return { kind: 'blank' };

  if (contents.applicationId !== null && contents.applicationId !== applicationId) {
    return { kind: 'other-app', applicationId: contents.applicationId };
  }

  if (contents.url === null) return { kind: 'not-ours' };
  if (!origins.some((origin) => addressesOrigin(contents.url as string, origin))) {
    return { kind: 'other-origin', url: contents.url };
  }
  if (contents.tagId === null) return { kind: 'other-origin', url: contents.url };

  if (contents.applicationId === null) {
    return { kind: 'no-app-record', tagId: contents.tagId };
  }

  // The order is checked on the raw list rather than on `readSticker`'s summary,
  // because the summary deliberately does not care — this is the one caller
  // that has to.
  const uriAt = records.findIndex(
    (record) => record.tnf === TNF_WELL_KNOWN && sameBytes(record.type, [RTD_URI]),
  );
  const aarAt = records.findIndex(
    (record) => record.tnf === TNF_EXTERNAL && utf8Decode(record.type) === AAR_TYPE,
  );
  if (aarAt < uriAt) return { kind: 'wrong-order', tagId: contents.tagId };

  return { kind: 'ready', tagId: contents.tagId };
}

/**
 * The id a URL carries, or null.
 *
 * The path shape is `/t/<id>`, which is what the intent filter's `pathPrefix`
 * matches and what `TapActivity` parses. The character class is the one
 * `tagIdSchema` enforces, restated rather than imported because this runs on a
 * chip's contents — arbitrary bytes from a stranger's sticker — and a permissive
 * read here would put an unvalidated string into a URL later.
 */
export function tagIdFrom(url: string): string | null {
  const match = /\/t\/([A-Za-z0-9_-]{6,64})\/?$/.exec(url);
  return match?.[1] ?? null;
}

/** Whether a URL sits on the origin this build's intent filter claims. */
function addressesOrigin(url: string, origin: string): boolean {
  const trimmed = origin.replace(/\/+$/, '');
  if (trimmed === '') return false;
  return url === trimmed || url.startsWith(`${trimmed}/`);
}

/** The URL a sticker for this id should carry. */
export function stickerUrl(origin: string, tagId: string): string {
  return `${origin.replace(/\/+$/, '')}/t/${tagId}`;
}

function decodeUri(payload: readonly number[]): string {
  const prefix = URI_PREFIXES[payload[0] ?? 0] ?? '';
  return prefix + utf8Decode(payload.slice(1));
}

function sameBytes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * UTF-8, by hand.
 *
 * `TextEncoder` is not something Hermes guarantees, and a polyfill for two
 * dozen ASCII characters would be a dependency on the startup path the tap is
 * measured against. Astral characters are handled because a chip can carry
 * anything and the read path shows what it found.
 */
export function utf8Encode(text: string): number[] {
  const bytes: number[] = [];

  for (const character of text) {
    const code = character.codePointAt(0) as number;

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }

  return bytes;
}

/** Malformed input yields U+FFFD rather than throwing: this reads strangers' chips. */
export function utf8Decode(bytes: readonly number[]): string {
  let text = '';

  for (let index = 0; index < bytes.length; ) {
    const first = bytes[index] as number;
    let code: number;
    let length: number;

    if (first < 0x80) {
      code = first;
      length = 1;
    } else if ((first & 0xe0) === 0xc0) {
      code = first & 0x1f;
      length = 2;
    } else if ((first & 0xf0) === 0xe0) {
      code = first & 0x0f;
      length = 3;
    } else if ((first & 0xf8) === 0xf0) {
      code = first & 0x07;
      length = 4;
    } else {
      text += '�';
      index += 1;
      continue;
    }

    // The continuation bytes are checked one at a time rather than by comparing
    // lengths first, so a truncated sequence and a corrupt one behave the same:
    // emit one replacement character and reconsider the offending byte on its
    // own. Skipping the whole declared length instead would swallow the next
    // valid character along with the bad one.
    let valid = true;
    for (let offset = 1; offset < length; offset += 1) {
      const next = bytes[index + offset];
      if (next === undefined || (next & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      code = (code << 6) | (next & 0x3f);
    }

    if (!valid) {
      text += '�';
      index += 1;
      continue;
    }

    text += String.fromCodePoint(code);
    index += length;
  }

  return text;
}

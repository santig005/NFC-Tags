/**
 * Our records through the library's own encoder, and back.
 *
 * This exists because of a defect that every other test in this repo was blind
 * to. `ndef.ts` emits `type` as bytes — correct, because bytes are what comes
 * off a chip — and the library's `encodeMessage` calls `stringToBytes` on that
 * field, so it wants a String. The seam bridged the two with a TypeScript cast,
 * which compiled, bundled, passed 869 tests, built a release APK, installed, and
 * then failed on the first real write with "undefined is not a function":
 * `.charCodeAt` on an array.
 *
 * A cast is an assertion that two shapes match. Nothing had ever checked it.
 *
 * `ndef-lib` is plain JavaScript with no React Native import, so the real
 * encoder runs here in Node — which makes this the only test in the suite that
 * can catch a disagreement with the library rather than with our idea of it.
 */

import { describe, expect, it } from 'vitest';
import { readSticker, stickerMessage, toEncodable } from './ndef';

// A CommonJS subpath with no type declarations, required rather than imported
// so it stays out of the module graph the app itself bundles.
const Ndef = require('react-native-nfc-manager/ndef-lib');

const URL = 'http://tags.example:8787/t/abc123def456';
const APP = 'dev.example.app';

describe('encoding a sticker with the library that will actually encode it', () => {
  it('does not throw, which is the whole of the bug this file exists for', () => {
    expect(() => Ndef.encodeMessage(toEncodable(stickerMessage(URL, APP)))).not.toThrow();
  });

  it('refuses our raw records, proving the conversion is doing something', () => {
    // Kept as an assertion rather than a comment: if the library ever starts
    // accepting byte types, this test failing is how we find out that the
    // conversion has become unnecessary.
    expect(() => Ndef.encodeMessage(stickerMessage(URL, APP))).toThrow();
  });

  it('round-trips through the library back to the same url, app and id', () => {
    const bytes = Ndef.encodeMessage(toEncodable(stickerMessage(URL, APP)));
    const decoded = Ndef.decodeMessage(bytes);

    // Back into our own shape, the way `nfc.ts` normalises what the platform
    // hands back after a write.
    const ours = decoded.map((record: { tnf: number; type: unknown; payload: number[] }) => ({
      tnf: record.tnf,
      type:
        typeof record.type === 'string'
          ? [...record.type].map((character) => character.charCodeAt(0))
          : (record.type as number[]),
      id: [],
      payload: record.payload,
    }));

    expect(readSticker(ours)).toMatchObject({
      url: URL,
      applicationId: APP,
      tagId: 'abc123def456',
    });
  });

  it('keeps the URI record first through the encoding', () => {
    const decoded = Ndef.decodeMessage(Ndef.encodeMessage(toEncodable(stickerMessage(URL, APP))));
    expect(decoded).toHaveLength(2);
    // `U` — the record that has to come before the application record.
    expect(String(decoded[0].type)).toBe('U');
  });
});

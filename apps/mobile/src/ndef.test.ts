/**
 * The byte-level tests, which are the only ones a chip cannot lie to.
 *
 * A record written wrongly reads back perfectly in NFC Tools and does nothing
 * when tapped, so "it looked right on screen" proves nothing. What is asserted
 * here is the sequence research.md §3 measured the dispatcher accepting.
 */

import { describe, expect, it } from 'vitest';
import type { NdefRecord } from './ndef';
import {
  AAR_TYPE,
  applicationRecord,
  readSticker,
  stickerMessage,
  stickerUrl,
  stickerVerdict,
  TNF_EXTERNAL,
  TNF_WELL_KNOWN,
  tagIdFrom,
  uriRecord,
  utf8Decode,
  utf8Encode,
} from './ndef';

const ORIGIN = 'http://tags.example:8787';
const APP = 'dev.example.app';
const URL = `${ORIGIN}/t/abc123def456`;

describe('uriRecord', () => {
  it('abbreviates http:// to the prefix byte research.md §3 measured', () => {
    const record = uriRecord('http://tags.example:8787/t/abc123def456');

    expect(record.tnf).toBe(TNF_WELL_KNOWN);
    // `U`.
    expect(record.type).toEqual([0x55]);
    expect(record.payload[0]).toBe(0x03);
    expect(utf8Decode(record.payload.slice(1))).toBe('tags.example:8787/t/abc123def456');
  });

  it('uses the https:// prefix for the domain this is heading towards', () => {
    expect(uriRecord('https://tags.example/t/abc123def456').payload[0]).toBe(0x04);
  });

  it('prefers the longest matching prefix', () => {
    // `http://www.` is 0x01 and `http://` is 0x03. Choosing the shorter one
    // would still decode correctly and waste eleven bytes of a 504-byte chip.
    const record = uriRecord('http://www.example.com/t/abc123def456');
    expect(record.payload[0]).toBe(0x01);
    expect(utf8Decode(record.payload.slice(1))).toBe('example.com/t/abc123def456');
  });

  it('falls back to no prefix for a scheme the table does not carry', () => {
    const record = uriRecord('nfctags://open');
    expect(record.payload[0]).toBe(0x00);
    expect(utf8Decode(record.payload.slice(1))).toBe('nfctags://open');
  });
});

describe('applicationRecord', () => {
  it('is an external record of type android.com:pkg carrying the applicationId', () => {
    const record = applicationRecord(APP);

    expect(record.tnf).toBe(TNF_EXTERNAL);
    expect(utf8Decode(record.type)).toBe(AAR_TYPE);
    expect(utf8Decode(record.payload)).toBe(APP);
  });
});

describe('stickerMessage', () => {
  it('puts the URI first and the AAR last', () => {
    // The single most breakable thing here. An AAR placed first launches the
    // app's launcher activity instead of TapActivity — the app opens, which
    // looks like success, and the tap is silently lost.
    const [first, second] = stickerMessage(URL, APP) as [NdefRecord, NdefRecord];

    expect(first.type).toEqual([0x55]);
    expect(utf8Decode(second.type)).toBe(AAR_TYPE);
  });

  it('round-trips back to the url, the app and the tag id', () => {
    expect(readSticker(stickerMessage(URL, APP))).toEqual({
      url: URL,
      applicationId: APP,
      tagId: 'abc123def456',
      otherRecords: 0,
      records: 2,
    });
  });
});

describe('readSticker', () => {
  it('reports a chip written by hand with no application record', () => {
    expect(readSticker([uriRecord(URL)])).toMatchObject({
      url: URL,
      applicationId: null,
      tagId: 'abc123def456',
    });
  });

  it('counts records it does not recognise rather than discarding them', () => {
    const text: NdefRecord = { tnf: TNF_WELL_KNOWN, type: utf8Encode('T'), id: [], payload: [] };
    expect(readSticker([text, uriRecord(URL)])).toMatchObject({
      url: URL,
      otherRecords: 1,
      records: 2,
    });
  });
});

describe('stickerVerdict', () => {
  const verdict = (records: NdefRecord[]) => stickerVerdict(records, [ORIGIN], APP);

  it('passes a chip carrying both records in order', () => {
    expect(verdict(stickerMessage(URL, APP))).toEqual({ kind: 'ready', tagId: 'abc123def456' });
  });

  it('calls an empty chip blank', () => {
    expect(verdict([])).toEqual({ kind: 'blank' });
  });

  it('catches the order being wrong, which every reader app calls fine', () => {
    const [uri, aar] = stickerMessage(URL, APP) as [NdefRecord, NdefRecord];
    expect(verdict([aar, uri])).toEqual({ kind: 'wrong-order', tagId: 'abc123def456' });
  });

  it('names the missing application record, since that is one rewrite away', () => {
    expect(verdict([uriRecord(URL)])).toEqual({ kind: 'no-app-record', tagId: 'abc123def456' });
  });

  it('reports a chip addressed to somebody else’s app', () => {
    expect(verdict(stickerMessage(URL, 'com.other.app'))).toEqual({
      kind: 'other-app',
      applicationId: 'com.other.app',
    });
  });

  it('reports a url this build’s intent filter does not match', () => {
    // The failure this catches is the one status.md §3 warns about: the origin
    // moved, the stickers did not, and the tap quietly goes to a browser.
    const stale = 'http://192.0.2.9:8787/t/abc123def456';
    expect(verdict(stickerMessage(stale, APP))).toEqual({ kind: 'other-origin', url: stale });
  });

  it('does not mistake a host that merely starts the same way', () => {
    const lookalike = `${ORIGIN}.evil.example/t/abc123def456`;
    expect(verdict(stickerMessage(lookalike, APP))).toMatchObject({ kind: 'other-origin' });
  });

  it('reports a chip that is simply something else', () => {
    const text: NdefRecord = { tnf: TNF_WELL_KNOWN, type: utf8Encode('T'), id: [], payload: [] };
    expect(verdict([text])).toEqual({ kind: 'not-ours' });
  });

  it('accepts a chip on any origin the build still claims', () => {
    // The whole point of the build declaring several: a sticker written before a
    // domain was adopted has to go on working, or an APK upgrade orphans every
    // chip already stuck to a bottle.
    const old = 'http://192.0.2.9:8787/t/abc123def456';
    expect(
      stickerVerdict(stickerMessage(old, APP), [ORIGIN, 'http://192.0.2.9:8787'], APP),
    ).toEqual({ kind: 'ready', tagId: 'abc123def456' });
  });

  it('refuses everything when the build claims no origin at all', () => {
    expect(stickerVerdict(stickerMessage(URL, APP), [], APP)).toMatchObject({
      kind: 'other-origin',
    });
  });
});

describe('tagIdFrom', () => {
  it('reads the id out of the path the intent filter matches', () => {
    expect(tagIdFrom('http://tags.example:8787/t/abc123def456')).toBe('abc123def456');
  });

  it('tolerates a trailing slash', () => {
    expect(tagIdFrom('https://tags.example/t/abc123def456/')).toBe('abc123def456');
  });

  it('refuses anything outside the id alphabet, since this comes off a stranger’s chip', () => {
    expect(tagIdFrom('https://tags.example/t/../../admin')).toBeNull();
    expect(tagIdFrom('https://tags.example/t/short')).toBeNull();
    expect(tagIdFrom('https://tags.example/other/abc123def456')).toBeNull();
  });
});

describe('stickerUrl', () => {
  it('does not double the slash when the origin carries one', () => {
    expect(stickerUrl('http://tags.example:8787/', 'abc123def456')).toBe(
      'http://tags.example:8787/t/abc123def456',
    );
  });
});

describe('utf8', () => {
  it('round-trips beyond ASCII, because a chip can carry anything', () => {
    for (const text of ['agua', 'café ☕', '日本語', '𝄞 clef']) {
      expect(utf8Decode(utf8Encode(text))).toBe(text);
    }
  });

  it('yields the replacement character rather than throwing on rubbish', () => {
    expect(utf8Decode([0xff, 0x41])).toBe('�A');
    expect(utf8Decode([0xe2, 0x28])).toBe('�(');
  });
});

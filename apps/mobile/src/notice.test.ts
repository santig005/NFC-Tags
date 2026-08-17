/**
 * Which tone a write gets, which is the whole of §1.4.
 *
 * "Not set up yet — add the server address and a device token in Settings" was
 * rendered in the success colour, in the same slot as "Water recorded", because
 * the screen carried a bare string and had nothing to tell them apart with.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { Notice } from './notice';
import { announce, notify, onNotice } from './notice';

function collect(): Notice[] {
  const seen: Notice[] = [];
  onNotice((notice) => seen.push(notice));
  return seen;
}

afterEach(() => onNotice(null));

describe('announce', () => {
  it('carries an error as an error', () => {
    const seen = collect();
    announce({ synced: false, error: 'Not set up yet' }, 'Recorded');

    expect(seen[0]).toMatchObject({ tone: 'error', text: 'Not set up yet' });
  });

  it('prefers the server’s own sentence when there is one', () => {
    const seen = collect();
    announce({ synced: true, message: '1.5 L of 2.5 L · on track' }, 'Recorded');

    expect(seen[0]).toMatchObject({ tone: 'ok', text: '1.5 L of 2.5 L · on track' });
  });

  it('does not call being queued a warning', () => {
    // Queued is this system's normal state, not a degraded one. Saying so in
    // yellow eight times a day teaches people that yellow means nothing.
    const seen = collect();
    announce({ synced: false }, 'Water recorded');

    expect(seen[0]).toMatchObject({ tone: 'ok', text: 'Water recorded' });
  });
});

describe('notify', () => {
  it('gives the same sentence twice a new identity, so the timer restarts', () => {
    const seen = collect();
    notify('ok', 'Water recorded');
    notify('ok', 'Water recorded');

    expect(seen).toHaveLength(2);
    expect(seen[0]?.id).not.toBe(seen[1]?.id);
  });

  it('says nothing rather than showing an empty bar', () => {
    // An `Error` with a blank message would otherwise render as a coloured
    // rectangle with no text in it, which is the same silence this prevents.
    const seen = collect();
    notify('error', '   ');

    expect(seen).toHaveLength(0);
  });
});

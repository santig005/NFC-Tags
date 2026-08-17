/**
 * The one place the app says something happened.
 *
 * Three findings collapse into this. §1.4: a failure was rendered in the success
 * colour, because the screen carried a bare string and could not tell "Water
 * recorded" from "Not set up yet". §1.5: the confirmation was drawn at the top
 * of a scroll view, so logging the fourth card down put it above the fold —
 * which with eight habits is the common case. §1.6: nothing ever cleared it, so
 * this morning's "not sent yet" was still asserting itself at midnight.
 *
 * So a notice carries its own tone, it is drawn once at the bottom of the app
 * where the thumb already is, and it expires.
 *
 * A module-level subscription rather than a context, for the same reason there
 * is no navigation library: one publisher, one subscriber, no tree to thread it
 * through, and nothing here justifies a dependency.
 */

export type Tone = 'ok' | 'warn' | 'error';

export interface Notice {
  tone: Tone;
  text: string;
  /** Bumped per notice so the same text twice still restarts the timer. */
  id: number;
}

type Listener = (notice: Notice) => void;

let listener: Listener | null = null;
let sequence = 0;

export function onNotice(next: Listener | null): void {
  listener = next;
}

export function notify(tone: Tone, text: string): void {
  const trimmed = text.trim();
  if (trimmed === '') return;

  sequence += 1;
  listener?.({ tone, text: trimmed, id: sequence });
}

/**
 * The shape every write in `dashboard.ts` already returns, read for its tone.
 *
 * `synced: false` is deliberately **not** a warning. Being queued is this
 * system's normal state, not a degraded one, and saying so in yellow eight times
 * a day teaches people that yellow means nothing.
 */
export function announce(
  outcome: { synced: boolean; message?: string | undefined; error?: string | undefined },
  fallback: string,
): void {
  if (outcome.error) {
    notify('error', outcome.error);
    return;
  }
  notify('ok', outcome.message ?? fallback);
}

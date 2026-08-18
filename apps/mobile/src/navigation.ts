/**
 * Who moved the screen, and why.
 *
 * Asked for after a real session on hardware where the Stickers flow kept
 * throwing itself back to the list mid-write. The symptom was impossible to
 * reason about from the outside: sometimes the write errored, sometimes the
 * screen simply changed, and nothing distinguished "I pressed something" from
 * "something happened to me".
 *
 * That distinction is the whole content of this file. A transition records
 * where it went and **what caused it**, and the causes are deliberately coarse:
 *
 *  - `press` — a person touched a control. The only cause that is never a bug.
 *  - `back` — the hardware or on-screen back, which share one implementation.
 *  - `flow` — a screen advancing its own state machine, like a hold finishing.
 *  - `system` — the platform did something to us: a foreground transition, an
 *    activity taking focus, a permission dialog.
 *  - `remount` — the screen was destroyed and rebuilt, losing everything it
 *    held. This is the one that looks like navigation and is not.
 *
 * Separate from `trace.ts` because that instrument answers "where did the time
 * go" and every entry carries a duration. A transition has no duration; it has
 * a cause. Folding them together would mean one list where half the rows have a
 * meaningless number in the column everything is sorted by.
 *
 * Same three properties, for the same reasons: in memory only, bounded, and
 * always on. An instrument you have to switch on is off when the problem
 * happens, and this problem only shows up with a chip in your hand.
 */

export type Cause = 'press' | 'back' | 'flow' | 'system' | 'remount';

export interface Move {
  at: number;
  /** Where the app ended up. */
  to: string;
  cause: Cause;
  /** Anything that makes the row self-explanatory a week later. */
  note?: string;
}

const CAPACITY = 120;

const moves: Move[] = [];

export function moved(to: string, cause: Cause, note?: string): void {
  moves.push({ at: Date.now(), to, cause, ...(note === undefined ? {} : { note }) });
  if (moves.length > CAPACITY) moves.shift();
}

/** Most recent first, which is the order anyone reading this wants. */
export function recentMoves(): Move[] {
  return [...moves].reverse();
}

export function clearMoves(): void {
  moves.length = 0;
}

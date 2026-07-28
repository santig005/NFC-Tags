/**
 * The single place the current time enters the system.
 *
 * The engine already refuses to read an ambient clock; the API keeps that
 * property so tests can freeze time instead of arranging to run at the right
 * hour of the day.
 */
export type Clock = () => number;

export const systemClock: Clock = () => Date.now();

export function fixedClock(instant: number): Clock {
  return () => instant;
}

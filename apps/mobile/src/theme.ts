/**
 * One palette, named by meaning rather than by colour.
 *
 * `behind` and `missed` are semantic and deliberately separate from `accent`:
 * what needs attention has to read as needing attention on its own, without
 * competing with whatever the app's own colour happens to be.
 */

import type { TextStyle } from 'react-native';

export const colour = {
  ground: '#101114',
  card: '#181a1f',
  cardQuiet: '#15161a',
  cardAttention: '#1c1a16',
  line: '#272b33',
  lineAttention: '#4a4127',
  /**
   * The rail and an unfilled window on it. They have to be clearly different:
   * a pending window is a promise the day still holds, and at four points of
   * lightness apart it reads as an empty rail instead.
   */
  track: '#1a1d22',
  trackSegment: '#3a4250',

  text: '#f2f4f6',
  muted: '#878e97',
  dim: '#636a73',

  accent: '#8ab4f8',
  accentInk: '#101114',
  done: '#81c995',
  behind: '#fdd663',
  missed: '#f28b82',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;

/** Digits that line up: a total that jitters as it changes reads as noise. */
export const tabular: TextStyle = { fontVariant: ['tabular-nums'] };

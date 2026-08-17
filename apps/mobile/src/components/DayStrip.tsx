/**
 * The day as a strip, which is the one picture this engine has always been.
 *
 * A habit is not a percentage — it is a handful of concrete opportunities laid
 * out in time, and the useful questions are *which* one was missed and *how
 * much day is left*. A progress bar answers neither. So each window is drawn
 * where it actually falls between the first opening and the last deadline, and
 * a marker shows where "now" cuts through them.
 *
 * Positions come from the server's own instants, so a habit type this file has
 * never heard of still renders correctly: a deadline is one long window near the
 * end of its day, a weekly quota is a week with sessions where they happened.
 */

import type { TodayWindow } from '@nfc-tags/schemas';
import { StyleSheet, Text, View } from 'react-native';
import type { Axis, Pace } from '../day';
import { colour, tabular } from '../theme';

export interface DayStripProps {
  windows: TodayWindow[];
  now: number;
  /**
   * How much should have been done by now, and how much actually has been.
   *
   * The strip said where the windows are and where now is, and left the reader
   * to do the arithmetic between them — which is the one question actually being
   * asked several times a day. The engine already answers it: `behind_by` comes
   * from the windows, and each window carries its `expected_value`.
   *
   * Drawn as a mark on the rail at the point the pace is at rather than as
   * another number, because the strip's whole argument is that a day is a shape
   * and not a percentage. Omitted for a habit with no expected amounts — a
   * deadline is done or it is not, and there is no pace to be behind.
   */
  pace?: Pace | null;
  /**
   * The span to draw against, shared by every strip on the screen. Without it a
   * habit with one window has that window *be* the axis, which renders a dose
   * due at nine in the morning as a bar from edge to edge.
   *
   * Ignored when the habit's own windows do not fit inside it — a weekly quota
   * is not a thing that happens within today.
   */
  axis?: Axis | null;
  /** Adds the opening and closing times underneath. Off in a dense list. */
  showEnds?: boolean;
  height?: number;
}

export function DayStrip({
  windows,
  now,
  axis,
  pace,
  showEnds = false,
  height = 9,
}: DayStripProps) {
  if (windows.length === 0) return null;

  const spans = windows
    .map((window) => ({
      window,
      opens: Date.parse(window.opens_at),
      due: Date.parse(window.due_at),
    }))
    .sort((a, b) => a.opens - b.opens);

  const first = spans[0]!;
  const last = spans[spans.length - 1]!;
  const fits = axis != null && first.opens >= axis.from && last.due <= axis.to;

  const start = fits ? axis.from : first.opens;
  const end = Math.max(fits ? axis.to : last.due, start + 1);
  const total = end - start;

  const position = (instant: number): number =>
    Math.min(100, Math.max(0, ((instant - start) / total) * 100));

  // Only inside the day it describes. A marker pinned to an edge would claim
  // yesterday's strip is about to expire.
  const nowAt = now >= start && now <= end ? position(now) : null;

  /**
   * How long the day has been slipping, drawn on the axis it happened on.
   *
   * From the deadline that was first missed to now, so the length of the band is
   * the length of the shortfall in time and its right-hand edge is the now-line
   * the eye is already using. Nothing is drawn when nothing is owed, which is
   * what makes its appearance mean something.
   */
  const slipping =
    pace && pace.since !== null && nowAt !== null && pace.since >= start
      ? { left: position(pace.since), width: Math.max(1, nowAt - position(pace.since)) }
      : null;

  return (
    <View
      style={[styles.frame, { height: height + (showEnds ? 18 : 8) }]}
      accessibilityRole="image"
      accessibilityLabel={describe(spans.length, pace)}
    >
      <View style={[styles.track, { height, borderRadius: height / 2 }]} />

      {/* Under the segments, so a satisfied window still reads as satisfied. */}
      {slipping === null ? null : (
        <View
          style={[
            styles.slipping,
            { left: `${slipping.left}%`, width: `${slipping.width}%`, height },
          ]}
        />
      )}

      {spans.map(({ window, opens, due }) => {
        const left = position(opens);
        // A hairline gap keeps two adjacent windows from reading as one bar.
        const width = Math.max(2, position(due) - left - 0.8);

        return (
          <View
            key={window.id}
            style={[
              styles.segment,
              fillOf(window),
              { left: `${left}%`, width: `${width}%`, height, borderRadius: height / 2 },
            ]}
          />
        );
      })}

      {nowAt === null ? null : (
        <View style={[styles.now, { left: `${nowAt}%`, height: height + 6 }]} />
      )}

      {showEnds ? (
        <View style={styles.ends}>
          <Text style={styles.endLabel}>{clockOf(start)}</Text>
          {pace && pace.behindBy > 0 ? (
            <Text style={styles.paceLabel}>{shortfall(pace)} behind</Text>
          ) : null}
          <Text style={styles.endLabel}>{clockOf(end)}</Text>
        </View>
      ) : null}
    </View>
  );
}

/**
 * The amount, in words, because the band says *when* and not *how much*.
 *
 * Only rendered where there is room for it. In a dense list the band alone is
 * the signal, and the card's own sentence — the engine's, verbatim — already
 * carries the number.
 */
function shortfall(pace: Pace): string {
  const value = Math.round(pace.behindBy * 100) / 100;
  if (pace.unit === 'ml' && value >= 1000) return `${Math.round(value / 100) / 10} L`;
  return pace.unit ? `${value} ${pace.unit}` : String(value);
}

/**
 * The strip read aloud.
 *
 * §3.5: `DayStrip` is pure `View`s, so TalkBack found nothing here at all — the
 * entire picture of the day was invisible to a screen reader while being the
 * thing the screen is built around.
 */
function describe(windows: number, pace: Pace | null | undefined): string {
  const shape = `${windows} ${windows === 1 ? 'window' : 'windows'} today`;
  if (!pace || pace.behindBy <= 0) return `${shape}, on pace`;
  return `${shape}, ${shortfall(pace)} behind`;
}

/**
 * What a window looks like, in the order the states actually matter.
 *
 * A partly filled window is drawn at partial opacity rather than as a fraction
 * of its own width: the width already means time, and one bar cannot honestly
 * carry two scales.
 */
function fillOf(window: TodayWindow) {
  if (window.status === 'satisfied') return { backgroundColor: colour.done };
  if (window.status === 'missed') return { backgroundColor: colour.missed, opacity: 0.45 };
  if (window.status === 'skipped') return { backgroundColor: colour.trackSegment, opacity: 0.5 };
  if (window.filled_value > 0) return { backgroundColor: colour.accent, opacity: 0.55 };
  return { backgroundColor: colour.trackSegment };
}

function clockOf(instant: number): string {
  const date = new Date(instant);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  frame: { position: 'relative', justifyContent: 'flex-start' },
  track: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    backgroundColor: colour.track,
  },
  segment: { position: 'absolute', top: 0 },
  slipping: { position: 'absolute', top: 0, backgroundColor: colour.behind, opacity: 0.22 },
  now: { position: 'absolute', top: -3, width: 1.5, backgroundColor: colour.text, opacity: 0.9 },
  ends: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  endLabel: { color: colour.muted, fontSize: 11, ...tabular },
  paceLabel: { color: colour.behind, fontSize: 11, fontWeight: '600', ...tabular },
});

/**
 * The tracker grid: dates down, habits across.
 *
 * Transposed from the paper version it is copied from, and the transposition is
 * the whole reason it fits on a phone. A bullet journal puts habits down the
 * left and days across the top because paper is landscape; thirty-one columns on
 * a six-inch screen is about twenty points each, enough for a dot and not enough
 * for a number. A phone is portrait and scrolls vertically for free, so the axis
 * that grows without bound — the dates — is the one that goes down, and the axis
 * that is a handful — the habits — goes across. Nothing has to rotate, no column
 * has to be frozen, and no new gesture has to be learnt.
 *
 * A column is labelled with the habit's emoji. "Organizar un espacio" does not
 * fit in a column and never will, and the icon is already how the app names a
 * habit on its cards.
 *
 * One component for both cadences. A weekly quota's cell is its period, which
 * `readGrid` already returns as one cell per week — so the only difference here
 * is what a row is labelled with, and it is not worth a second component.
 */

import { StyleSheet, Text, View } from 'react-native';
import type { Cadence, CellState, Grid, GridCell, GridHabit } from '../grid';
import { completionOf } from '../grid';
import { addDays, weekdayOf } from '../month';
import { colour, space, tabular } from '../theme';
import { Tappable } from './Tappable';

const WEEKDAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

export interface HabitGridProps {
  grid: Grid | null;
  cadence: Cadence;
  today: string;
  /** Opening a date is only offered where there is one date to open. */
  onOpenDay: (localDate: string) => void;
}

export function HabitGrid({ grid, cadence, today, onOpenDay }: HabitGridProps) {
  const habits = (grid?.habits ?? []).filter((habit) => habit.cadence === cadence);
  const dates = datesOf(habits);

  if (habits.length === 0) {
    return (
      <Text style={styles.empty}>
        {cadence === 'day'
          ? 'No daily habits yet.'
          : 'No weekly habits yet. A habit with a weekly target appears here.'}
      </Text>
    );
  }

  return (
    <View style={styles.frame}>
      <View style={styles.headerRow}>
        <View style={styles.dateLabel} />
        {habits.map((habit) => (
          <View key={habit.key} style={styles.column}>
            <Text style={styles.icon} numberOfLines={1}>
              {habit.icon ?? habit.name.slice(0, 1).toUpperCase()}
            </Text>
          </View>
        ))}
      </View>

      {dates.map((date) => (
        <Row
          key={date}
          date={date}
          habits={habits}
          cadence={cadence}
          isToday={cadence === 'day' && date === today}
          onOpen={cadence === 'day' ? () => onOpenDay(date) : undefined}
        />
      ))}

      <View style={styles.footerRow}>
        <Text style={[styles.dateLabel, styles.footerLabel]}>done</Text>
        {habits.map((habit) => {
          const { percent } = completionOf(habit);
          return (
            <View key={habit.key} style={styles.column}>
              {/* An em dash, not 0%: nothing to divide is not total failure. */}
              <Text style={styles.percent}>{percent === null ? '—' : `${percent}%`}</Text>
            </View>
          );
        })}
      </View>

      <Text style={styles.footnote}>
        Complete {cadence === 'day' ? 'days' : 'weeks'} out of the ones there is a verdict for.
        Anything with no record is left out of both halves.
      </Text>
    </View>
  );
}

function Row({
  date,
  habits,
  cadence,
  isToday,
  onOpen,
}: {
  date: string;
  habits: GridHabit[];
  cadence: Cadence;
  isToday: boolean;
  onOpen?: () => void;
}) {
  const body = (
    <View style={[styles.row, isToday ? styles.todayRow : null]}>
      <Text style={[styles.dateLabel, styles.dateText, isToday ? styles.todayText : null]}>
        {label(date, cadence)}
      </Text>
      {habits.map((habit) => (
        <View key={habit.key} style={styles.column}>
          <Cell cell={habit.cells.find((entry) => entry.localDate === date)} />
        </View>
      ))}
    </View>
  );

  // Only a daily row has a day to open. A period has no single date to correct,
  // and a tap that silently picked its first day would be a lie about what was
  // opened.
  return onOpen ? <Tappable onPress={onOpen}>{body}</Tappable> : body;
}

/**
 * One mark.
 *
 * The two blanks are the important part. `unknown` gets a dim dot — the app has
 * no record and says so — and `off` gets nothing at all, because the habit was
 * not being asked for. Drawing them the same way would be the paper tracker's
 * one real flaw: on paper an empty box is both "I failed" and "this was never
 * mine to do", and the whole point of having the log behind this is that it can
 * tell them apart.
 *
 * `missed` is an outline rather than a solid, and that is deliberate too. A
 * month of solid red is a wall, and a wall is the thing people close the app to
 * stop looking at.
 */
function Cell({ cell }: { cell: GridCell | undefined }) {
  const state: CellState = cell?.state ?? 'unknown';

  if (state === 'off') return <View style={styles.mark} />;
  if (state === 'unknown') {
    return (
      <View style={styles.mark}>
        <View style={styles.dot} />
      </View>
    );
  }
  if (state === 'satisfied') return <View style={[styles.mark, styles.satisfied]} />;
  if (state === 'missed') return <View style={[styles.mark, styles.missed]} />;
  if (state === 'pending') return <View style={[styles.mark, styles.pending]} />;

  // Partial, which is the state a cross cannot hold: the amount is drawn as the
  // share of the cell it filled.
  const share =
    cell && cell.expected !== null && cell.expected > 0
      ? Math.min(1, Math.max(0.12, cell.filled / cell.expected))
      : 0.5;

  return (
    <View style={[styles.mark, styles.partialTrack]}>
      <View style={[styles.partialFill, { height: `${share * 100}%` }]} />
    </View>
  );
}

/** The legend, without which six states are a puzzle rather than a report. */
export function GridLegend() {
  return (
    <View style={styles.legend}>
      <Key style={styles.satisfied} label="done" />
      <Key style={styles.partialTrack} label="part" />
      <Key style={styles.missed} label="missed" />
      <Key style={styles.pending} label="open" />
      <Key dot label="no record" />
      <Key label="not asked" />
    </View>
  );
}

function Key({ style, label, dot }: { style?: object; label: string; dot?: boolean }) {
  return (
    <View style={styles.key}>
      <View style={[styles.keyMark, style]}>{dot ? <View style={styles.dot} /> : null}</View>
      <Text style={styles.keyLabel}>{label}</Text>
    </View>
  );
}

/**
 * Every date any of these rows has a cell for.
 *
 * A union rather than the first row's dates, because a habit created midway
 * through the month has cells only from its creation — taking one row's list
 * would silently crop the grid to whichever habit happened to be first.
 */
function datesOf(habits: GridHabit[]): string[] {
  const dates = new Set<string>();
  for (const habit of habits) {
    for (const cell of habit.cells) dates.add(cell.localDate);
  }
  return [...dates].sort();
}

function label(date: string, cadence: Cadence): string {
  const day = Number(date.slice(8));
  if (cadence === 'day') return `${day} ${WEEKDAY_LETTERS[weekdayOf(date) - 1] ?? ''}`;
  return `${day}–${Number(addDays(date, 6).slice(8))}`;
}

const MARK = 18;

const styles = StyleSheet.create({
  frame: { marginTop: space.sm },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingBottom: space.xs,
    borderBottomWidth: 1,
    borderBottomColor: colour.line,
  },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 3 },
  todayRow: { backgroundColor: colour.cardQuiet, borderRadius: 6 },
  dateLabel: { width: 44, paddingLeft: space.xs },
  dateText: { color: colour.dim, fontSize: 11, ...tabular },
  todayText: { color: colour.text, fontWeight: '600' },
  column: { flex: 1, minWidth: MARK + 4, alignItems: 'center' },
  icon: { fontSize: 15 },

  mark: {
    width: MARK,
    height: MARK,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  satisfied: { backgroundColor: colour.done },
  missed: { borderWidth: 1, borderColor: colour.missed },
  pending: { borderWidth: 1, borderColor: colour.line },
  partialTrack: { backgroundColor: colour.track, justifyContent: 'flex-end' },
  partialFill: { width: '100%', backgroundColor: colour.behind },
  dot: { width: 4, height: 4, borderRadius: 2, backgroundColor: colour.line },

  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: space.md, marginTop: space.md },
  key: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  keyMark: {
    width: 12,
    height: 12,
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyLabel: { color: colour.dim, fontSize: 11 },

  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: space.xs,
    paddingTop: space.sm,
    borderTopWidth: 1,
    borderTopColor: colour.line,
  },
  footerLabel: { color: colour.dim, fontSize: 11 },
  percent: { color: colour.muted, fontSize: 11, ...tabular },
  footnote: { color: colour.dim, fontSize: 11, lineHeight: 16, marginTop: space.sm },

  empty: { color: colour.muted, fontSize: 13, marginTop: space.lg },
});

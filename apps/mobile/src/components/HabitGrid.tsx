/**
 * The tracker grid, in whichever direction the glass affords.
 *
 * Two layouts of one table, and the choice is the whole design:
 *
 *  - **Portrait puts the dates down the side.** A bullet journal is landscape
 *    because paper is; thirty-one columns on a six-inch screen is about twenty
 *    points each, enough for a dot and not for a number. A phone scrolls
 *    vertically for free, so the axis that grows without bound goes down and the
 *    handful — the habits — goes across.
 *  - **Landscape puts them across the top**, which is the paper arrangement, and
 *    is worth having precisely because a wide screen is the one place it fits.
 *    Rotating is not a bigger version of the same picture; it is the other one.
 *
 * The choice is not just the shape of the screen, though: `width > height` says
 * the glass is wide, not that the table fits it. `fitsDatesAcross` checks the
 * second thing — the fixed columns plus a date's worth of width for every date,
 * against the window width minus an approximate allowance for the screen's own
 * padding — and only when both hold does the paper arrangement render. A phone
 * narrower than a Pixel 9a cannot fit thirty-one dates across even sideways, and
 * `dateColumn`'s `minWidth` means it would not shrink to try; it would overflow
 * the frame and lose the last few days off the right edge with no scroll and no
 * sign anything was cut. Falling back to portrait instead is the safe direction
 * for the estimate to be wrong in, and it is set up to be wrong that way: the
 * allowance for the screen's padding is deliberately larger than the padding, so
 * this gives up the layout on a screen that might just have held it rather than
 * drawing one that spills.
 *
 * Columns and rows are labelled with the habit's emoji either way. "Organizar un
 * espacio" does not fit in a column and never will, and the icon is already how
 * the app names a habit on its cards.
 *
 * One component for both cadences, too. A weekly quota's cell is its period,
 * which `readGrid` already returns as one cell per week, so the only difference
 * is what a date is called.
 *
 * **Landscape does not open a day.** In portrait a whole row is the target; the
 * same affordance sideways would be a single cell, which at these column widths
 * is about twenty-five points — below the guideline this app measured itself
 * against and found it was failing (§3.4). A read view that cannot be tapped is
 * better than a target that misses.
 */

import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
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
  /** Opening a date is only offered where a row is one date. */
  onOpenDay: (localDate: string) => void;
}

export function HabitGrid({ grid, cadence, today, onOpenDay }: HabitGridProps) {
  const { width, height } = useWindowDimensions();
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

  const shared = { habits, dates, cadence, today };

  return width > height && fitsDatesAcross(width, dates.length) ? (
    <DatesAcross {...shared} />
  ) : (
    <DatesDown {...shared} onOpenDay={onOpenDay} />
  );
}

/**
 * Whether this grid would render as the dates-across layout.
 *
 * `HistoryScreen` needs this too, to decide whether its subtitle can promise a
 * tap — and it has to ask this exact question rather than re-deriving the
 * window shape and the fit rule itself, or the copy and the layout could each
 * change independently and disagree about which one is on screen.
 */
export function isDatesAcross(
  grid: Grid | null,
  cadence: Cadence,
  width: number,
  height: number,
): boolean {
  if (width <= height) return false;
  const habits = (grid?.habits ?? []).filter((habit) => habit.cadence === cadence);
  if (habits.length === 0) return false;
  return fitsDatesAcross(width, datesOf(habits).length);
}

/**
 * Whether the dates-across table fits the available width.
 *
 * The table needs the two fixed columns plus one column per date, each no
 * narrower than `DATE_COLUMN_MIN_WIDTH` — the same widths `styles` reserves, by
 * the same constants, so this cannot drift from what actually gets drawn.
 *
 * What it is measured against is the window less `GUTTER`, because this file
 * cannot see the screen's own padding without measuring the rendered frame, and
 * measuring would mean deciding the layout after the first paint — a visible
 * jump. `GUTTER` is therefore an estimate, and it is deliberately a generous
 * one: `useWindowDimensions` reports the whole window, and this app has no
 * safe-area handling anywhere — `App.tsx` pads the status bar with a hard 32 —
 * so in landscape a display cutout or a gesture bar takes a strip off one side
 * that nothing here is told about. Being generous spends a column that might
 * have fitted; being exact would let a layout through that clips the last dates
 * off the right edge with no scroll and no sign they are missing, which is the
 * failure this function exists to prevent.
 */
function fitsDatesAcross(windowWidth: number, dateCount: number): boolean {
  const available = windowWidth - GUTTER;
  const needed = HABIT_LABEL_WIDTH + PERCENT_COLUMN_WIDTH + dateCount * DATE_COLUMN_MIN_WIDTH;
  return available >= needed;
}

interface LayoutProps {
  habits: GridHabit[];
  dates: string[];
  cadence: Cadence;
  today: string;
}

/** Portrait: a row is a date, a column is a habit, and the figures sit under. */
function DatesDown({
  habits,
  dates,
  cadence,
  today,
  onOpenDay,
}: LayoutProps & {
  onOpenDay: (localDate: string) => void;
}) {
  return (
    <View style={styles.frame}>
      <View style={styles.headerRow}>
        <View style={styles.dateLabel} />
        {habits.map((habit) => (
          <View key={habit.key} style={styles.column}>
            <Text style={styles.icon} numberOfLines={1}>
              {iconOf(habit)}
            </Text>
          </View>
        ))}
      </View>

      {dates.map((date) => (
        <DateRow
          key={date}
          date={date}
          habits={habits}
          cadence={cadence}
          isToday={cadence === 'day' && date === today}
          onOpen={cadence === 'day' ? () => onOpenDay(date) : undefined}
        />
      ))}

      <View style={styles.footerRow}>
        <Text style={[styles.dateLabel, styles.mutedSmall]}>done</Text>
        {habits.map((habit) => (
          <View key={habit.key} style={styles.column}>
            <Percent habit={habit} />
          </View>
        ))}
      </View>

      <Footnote cadence={cadence} />
    </View>
  );
}

function DateRow({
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
  const row = (
    <View style={[styles.row, isToday ? styles.todayRow : null]}>
      <Text style={[styles.dateLabel, styles.dateText, isToday ? styles.todayText : null]}>
        {label(date, cadence)}
      </Text>
      {habits.map((habit) => (
        <View key={habit.key} style={styles.column}>
          <Cell cell={cellAt(habit, date)} />
        </View>
      ))}
    </View>
  );

  // Only a daily row has a day to open. A period has no single date to correct,
  // and a tap that silently picked its first day would be a lie about what was
  // opened.
  return onOpen ? <Tappable onPress={onOpen}>{row}</Tappable> : row;
}

/** Landscape: the paper arrangement — a row is a habit, a column is a date. */
function DatesAcross({ habits, dates, cadence, today }: LayoutProps) {
  return (
    <View style={styles.frame}>
      <View style={styles.headerRow}>
        <View style={styles.habitLabel} />
        {dates.map((date) => (
          <View key={date} style={styles.dateColumn}>
            <Text
              style={[
                styles.mutedSmall,
                cadence === 'day' && date === today ? styles.todayText : null,
              ]}
              numberOfLines={1}
            >
              {columnLabel(date, cadence)}
            </Text>
          </View>
        ))}
        <Text style={[styles.percentColumn, styles.mutedSmall, styles.percentHeaderText]}>
          done
        </Text>
      </View>

      {habits.map((habit) => (
        <View key={habit.key} style={styles.row}>
          <Text style={[styles.habitLabel, styles.icon]} numberOfLines={1}>
            {iconOf(habit)}
          </Text>
          {dates.map((date) => (
            <View key={date} style={styles.dateColumn}>
              <Cell cell={cellAt(habit, date)} />
            </View>
          ))}
          <View style={styles.percentColumn}>
            <Percent habit={habit} />
          </View>
        </View>
      ))}

      <Footnote cadence={cadence} />
    </View>
  );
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

function Percent({ habit }: { habit: GridHabit }) {
  const { percent } = completionOf(habit);
  // An em dash, not 0%: nothing to divide is not total failure.
  return <Text style={styles.percentText}>{percent === null ? '—' : `${percent}%`}</Text>;
}

function Footnote({ cadence }: { cadence: Cadence }) {
  return (
    <Text style={styles.footnote}>
      Complete {cadence === 'day' ? 'days' : 'weeks'} out of the ones there is a verdict for.
      Anything with no record is left out of both halves.
    </Text>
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

function cellAt(habit: GridHabit, date: string): GridCell | undefined {
  return habit.cells.find((entry) => entry.localDate === date);
}

function iconOf(habit: GridHabit): string {
  return habit.icon ?? habit.name.slice(0, 1).toUpperCase();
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

/**
 * The dates-across column heading — narrower than `label`, because a landscape
 * column is narrower than a portrait row.
 *
 * A day cadence keeps the bare day-of-month: `label`'s "3 W" carries a weekday
 * letter a portrait row has room for and a ~20pt column does not. A week
 * cadence still needs the range, though — a weekly cell is its whole period,
 * and a column headed "1" reads as day one rather than the week of the first —
 * so that half is exactly `label`, which already spells the range out.
 */
function columnLabel(date: string, cadence: Cadence): string {
  if (cadence === 'day') return String(Number(date.slice(8)));
  return label(date, cadence);
}

const MARK = 18;
/** Landscape's fixed edges. Named here because `fitsDatesAcross` reasons about
 * exactly these widths and must not drift from what `styles` below reserves. */
const HABIT_LABEL_WIDTH = 32;
const PERCENT_COLUMN_WIDTH = 44;
const DATE_COLUMN_MIN_WIDTH = MARK + 2;

/**
 * What `fitsDatesAcross` sets aside: the screen's own horizontal padding, twice,
 * plus an allowance for whatever the system takes off the sides in landscape and
 * does not tell this app about. A Pixel 9a is about 923dp wide sideways and a
 * full month needs 696 of it, so the allowance costs nothing on the phone this
 * was built for and buys the margin on a narrower one.
 */
const GUTTER = 2 * space.lg + 48;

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

  // Landscape's two fixed edges, with the dates taking whatever is between.
  habitLabel: { width: HABIT_LABEL_WIDTH, textAlign: 'center' },
  dateColumn: { flex: 1, minWidth: DATE_COLUMN_MIN_WIDTH, alignItems: 'center' },
  percentColumn: { width: PERCENT_COLUMN_WIDTH, alignItems: 'flex-end', paddingRight: space.xs },
  // `alignItems` on `percentColumn` right-aligns the `<View>` it wraps around
  // each row's `Percent`, but the header reuses the same style directly on a
  // `<Text>`, where `alignItems` has no effect — so the header needs its own
  // `textAlign` to land in the same place as the figures under it.
  percentHeaderText: { textAlign: 'right' },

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

  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: space.xs,
    paddingTop: space.sm,
    borderTopWidth: 1,
    borderTopColor: colour.line,
  },
  mutedSmall: { color: colour.dim, fontSize: 11, ...tabular },
  percentText: { color: colour.muted, fontSize: 11, ...tabular },
  footnote: { color: colour.dim, fontSize: 11, lineHeight: 16, marginTop: space.sm },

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

  empty: { color: colour.muted, fontSize: 13, marginTop: space.lg },
});

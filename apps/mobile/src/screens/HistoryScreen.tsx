/**
 * The days behind you, as a month, and a way back into any of them.
 *
 * This was a fourteen-day list, and it was a list because a grid could not be
 * drawn honestly: materialising a day used to mint the plan it was drawn
 * against, from *today's* configuration, so a month would have manufactured a
 * month of plans that were never the plan and written them down. With a version
 * behind every date that stopped being true — which is what goals-that-evolve
 * §0 means when it says the three features asked for are one change.
 *
 * Two things it still deliberately does not do. It does not colour a day red for
 * having no record: a day the app never saw is not a day you failed, and the
 * calendar the server serves gets this wrong by reporting both as the same code.
 * And it does not show a streak, because a streak is a claim about a run and
 * this is a grid of facts.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { GridLegend, HabitGrid, isDatesAcross } from '../components/HabitGrid';
import { Tappable } from '../components/Tappable';
import type { Fetched, GridView, MonthView } from '../dashboard';
import { loadGrid, loadMonth } from '../dashboard';
import { addMonths, boundsFor, canGoBack, canGoForward, monthCells, monthOf } from '../month';
import { colour, space, tabular } from '../theme';

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

/**
 * The three ways to look at the same month.
 *
 * One screen rather than a fourth tab: these answer one question — how did it
 * go — in three shapes, and splitting them would make somebody navigate to
 * compare. The calendar is the day at a glance, the two grids are habit by
 * habit, and the month being shown survives switching between them.
 */
type Mode = 'calendar' | 'daily' | 'weekly';

const MODES: { key: Mode; label: string }[] = [
  { key: 'calendar', label: 'Calendar' },
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
];

export function HistoryScreen({ onOpenDay }: { onOpenDay: (localDate: string) => void }) {
  const [month, setMonth] = useState<string | null>(null);
  const [state, setState] = useState<Fetched<MonthView>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [grid, setGrid] = useState<Fetched<GridView>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [mode, setMode] = useState<Mode>('calendar');
  const [loading, setLoading] = useState(true);
  const { width, height } = useWindowDimensions();

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      // The first load has no month yet, so it asks for the one today is in and
      // learns which that is from the answer.
      const asked = month ?? monthOf(isoToday());

      // Only the shape being shown. Loading both would compute a month twice for
      // a screen that can only draw one of them.
      const result = mode === 'calendar' ? await loadMonth(asked) : await loadGrid(asked);
      if (mode === 'calendar') setState(result as Fetched<MonthView>);
      else setGrid(result as Fetched<GridView>);

      if (month === null && result.value) setMonth(monthOf(result.value.today));
    } finally {
      setLoading(false);
    }
  }, [month, mode]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const view = state.value;
  const gridView = grid.value;

  // From whichever half has answered. Both carry the same two facts, so the
  // header does not change when the body does — a month that jumped back to
  // today on every switch would be the screen losing your place.
  const today = view?.today ?? gridView?.today ?? isoToday();
  const shown = month ?? monthOf(today);
  const bounds = boundsFor(view?.recordedFrom ?? gridView?.recordedFrom ?? null, today);
  const byDate = new Map((view?.days ?? []).map((day) => [day.localDate, day]));
  const error = mode === 'calendar' ? state.error : grid.error;

  // Only the daily grid can lose its tap to the fallback in `isDatesAcross` —
  // weekly rows never open a day regardless of layout, and the calendar always
  // does — so this is the one case the subtitle has to hedge on.
  const dailyAcross =
    mode === 'daily' && isDatesAcross(gridView?.grid ?? null, 'day', width, height);

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <View style={styles.header}>
        <Tappable
          style={styles.arrow}
          disabled={!canGoBack(shown, bounds)}
          onPress={() => setMonth(addMonths(shown, -1))}
        >
          <Text style={[styles.arrowText, canGoBack(shown, bounds) ? null : styles.arrowOff]}>
            ‹
          </Text>
        </Tappable>

        <Text style={styles.title}>{monthName(shown)}</Text>

        <Tappable
          style={styles.arrow}
          disabled={!canGoForward(shown, bounds)}
          onPress={() => setMonth(addMonths(shown, 1))}
        >
          <Text style={[styles.arrowText, canGoForward(shown, bounds) ? null : styles.arrowOff]}>
            ›
          </Text>
        </Tappable>
      </View>

      <View style={styles.modes}>
        {MODES.map((entry) => (
          <Tappable
            key={entry.key}
            style={[styles.mode, mode === entry.key ? styles.modeOn : null]}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === entry.key }}
            onPress={() => setMode(entry.key)}
          >
            <Text style={[styles.modeLabel, mode === entry.key ? styles.modeLabelOn : null]}>
              {entry.label}
            </Text>
          </Tappable>
        ))}
      </View>

      <Text style={styles.subtitle}>
        {mode === 'weekly'
          ? 'One cell per week, because a weekly target is not owed on any one day.'
          : dailyAcross
            ? 'Turn the phone upright to open a day.'
            : 'Tap a day to see it, or to correct it.'}
      </Text>

      {error ? <Text style={styles.warning}>{error}</Text> : null}

      {mode === 'calendar' ? (
        calendarBody()
      ) : (
        <>
          <HabitGrid
            grid={gridView?.grid ?? null}
            cadence={mode === 'weekly' ? 'week' : 'day'}
            today={today}
            onOpenDay={onOpenDay}
          />
          <GridLegend />
        </>
      )}

      <Text style={styles.note}>
        A day with no record is not a day you failed — it is a day nothing was written down, and it
        is drawn as neither.
      </Text>
    </ScrollView>
  );

  // A plain call, not a nested component: declaring a component inside a render
  // gives it a new identity every pass, which remounts the whole subtree.
  function calendarBody() {
    return (
      <>
        <View style={styles.weekdays}>
          {WEEKDAYS.map((label, index) => (
            <Text key={`${label}-${index}`} style={styles.weekday}>
              {label}
            </Text>
          ))}
        </View>

        <View style={styles.grid}>
          {monthCells(shown).map((cell, index) => {
            if (cell.localDate === null) return <View key={`blank-${index}`} style={styles.cell} />;

            const day = byDate.get(cell.localDate);
            const isToday = cell.localDate === view?.today;

            return (
              <Tappable
                key={cell.localDate}
                style={[styles.cell, styles.day, isToday ? styles.today : null]}
                onPress={() => onOpenDay(cell.localDate!)}
              >
                <Text style={[styles.dayNumber, isToday ? styles.todayText : null]}>
                  {Number(cell.localDate.slice(8))}
                </Text>
                <View style={[styles.pip, { backgroundColor: pipColour(day) }]} />
              </Tappable>
            );
          })}
        </View>

        {view && view.days.length > 0 ? (
          <Text style={styles.footnote}>
            {view.days.filter((day) => day.applicable > 0 && day.done === day.applicable).length} of{' '}
            {view.days.filter((day) => day.applicable > 0).length} days complete this month.
          </Text>
        ) : null}
      </>
    );
  }
}

/**
 * The colour of a day's dot.
 *
 * A day nothing applied to and a day nothing was recorded on are both left
 * blank, which is the point: this grid says what happened, and "no record" is
 * not a verdict.
 */
function pipColour(
  day: { applicable: number; done: number; anyLogged: boolean } | undefined,
): string {
  if (!day || day.applicable === 0) return 'transparent';
  if (day.done === day.applicable) return colour.done;
  if (day.done > 0 || day.anyLogged) return colour.behind;
  return colour.line;
}

function monthName(month: string): string {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year ?? 1970, (index ?? 1) - 1, 1)).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Only a first guess at which month to ask for; the answer carries the real one. */
function isoToday(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.sm, paddingBottom: space.xl },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  arrow: { paddingHorizontal: space.md, paddingVertical: space.xs },
  arrowText: { color: colour.accent, fontSize: 24 },
  arrowOff: { color: colour.line },
  title: { color: colour.text, fontSize: 20, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13 },
  modes: { flexDirection: 'row', gap: space.xs, marginTop: space.xs },
  mode: {
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colour.line,
  },
  modeOn: { backgroundColor: colour.card, borderColor: colour.accent },
  modeLabel: { color: colour.muted, fontSize: 12 },
  modeLabelOn: { color: colour.text, fontWeight: '600' },
  warning: { color: colour.missed, fontSize: 12 },
  weekdays: { flexDirection: 'row', marginTop: space.sm },
  weekday: { flex: 1, textAlign: 'center', color: colour.dim, fontSize: 11 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: `${100 / 7}%`, aspectRatio: 1, padding: 3 },
  day: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  today: { borderRadius: 10, borderWidth: 1, borderColor: colour.line },
  dayNumber: { color: colour.muted, fontSize: 13, ...tabular },
  todayText: { color: colour.text, fontWeight: '600' },
  pip: { width: 6, height: 6, borderRadius: 3 },
  footnote: { color: colour.muted, fontSize: 12, marginTop: space.sm, ...tabular },
  note: { color: colour.dim, fontSize: 11, lineHeight: 16 },
});

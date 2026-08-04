/**
 * The days behind you, and a way back into any of them.
 *
 * The dashboard answers "how is today going". This answers the question that
 * comes next and had no surface at all: *how has it been going*, and — because
 * the engine can rebuild any day from the log — a way to correct one that is
 * wrong.
 *
 * Two things it deliberately does not do. It does not colour a day red for
 * having no record: a day the app never saw is not a day you failed, and the
 * calendar the server serves gets this wrong by reporting both as the same
 * code. And it does not show a streak, because a streak is a claim about a run
 * and this is a list of facts.
 */

import { useCallback, useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { loadHistory } from '../dashboard';
import type { Fetched } from '../dashboard';
import type { DayRollup } from '../engine';
import { colour, space, tabular } from '../theme';

/** Two weeks: enough to see a pattern, short enough to rebuild in a blink. */
const DAYS = 14;

export function HistoryScreen({ onOpenDay }: { onOpenDay: (localDate: string) => void }) {
  const [state, setState] = useState<Fetched<DayRollup[]>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setState(await loadHistory(DAYS));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rows = [...(state.value ?? [])].reverse();

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Text style={styles.title}>The last {DAYS} days</Text>
      <Text style={styles.subtitle}>Tap a day to see it, or to correct it.</Text>

      {state.error ? <Text style={styles.warning}>{state.error}</Text> : null}

      {rows.map((row) => (
        <DayRow key={row.localDate} row={row} onPress={() => onOpenDay(row.localDate)} />
      ))}

      {rows.length === 0 && !loading && !state.error ? (
        <Text style={styles.empty}>Nothing recorded yet.</Text>
      ) : null}
    </ScrollView>
  );
}

function DayRow({ row, onPress }: { row: DayRollup; onPress: () => void }) {
  // Three states, and the third one is the point: a day nothing applied to is
  // not a day that went badly. It reads grey, not red.
  const nothingApplied = row.applicable === 0;
  const complete = !nothingApplied && row.done === row.applicable;

  return (
    <Pressable style={styles.row} onPress={onPress}>
      <View style={styles.rowMain}>
        <Text style={styles.date}>{weekdayOf(row.localDate)}</Text>
        <Text style={styles.dateFull}>{row.localDate}</Text>
      </View>

      <View style={styles.rowRight}>
        <Text
          style={[
            styles.score,
            nothingApplied ? styles.scoreQuiet : complete ? styles.scoreDone : styles.scoreOpen,
          ]}
        >
          {nothingApplied ? '—' : `${row.done}/${row.applicable}`}
        </Text>
        <View
          style={[
            styles.pip,
            {
              backgroundColor: nothingApplied
                ? colour.line
                : complete
                  ? colour.done
                  : row.anyLogged
                    ? colour.behind
                    : colour.missed,
            },
          ]}
        />
      </View>
    </Pressable>
  );
}

function weekdayOf(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  if (!year || !month || !day) return localDate;
  // Built as a local date rather than parsed as an instant, so a negative offset
  // cannot land it on the day before.
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
  });
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.xs, paddingBottom: space.xl },
  title: { color: colour.text, fontSize: 22, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13, marginBottom: space.sm },
  empty: { color: colour.muted, fontSize: 14 },
  warning: { color: colour.missed, fontSize: 12, marginBottom: space.sm },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: colour.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colour.line,
    paddingVertical: 12,
    paddingHorizontal: 14,
  },
  rowMain: { flexShrink: 1 },
  rowRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  date: { color: colour.text, fontSize: 14, fontWeight: '600' },
  dateFull: { color: colour.dim, fontSize: 11, ...tabular },
  score: { fontSize: 14, fontWeight: '600', ...tabular },
  scoreDone: { color: colour.done },
  scoreOpen: { color: colour.muted },
  scoreQuiet: { color: colour.dim },
  pip: { width: 10, height: 10, borderRadius: 5 },
});

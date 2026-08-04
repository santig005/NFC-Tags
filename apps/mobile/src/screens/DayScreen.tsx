/**
 * One past day, and what it would take to correct it.
 *
 * Reading a past day is free — the engine rebuilds any date from the log with
 * the same pass that builds today. **Writing** to one is not, and that gap is
 * the honest content of this screen right now.
 *
 * `backfill_hours` is 36 on every habit. It exists for a good reason: a tap that
 * sat in a queue for two days must not silently revive a window that was missed,
 * because the value of a reminder system is that "missed" means missed. But it
 * cannot tell a stale queued tap from somebody deliberately saying "I did drink
 * that, on Tuesday, and forgot to log it" — and those need opposite treatment.
 *
 * So this screen shows the day and says plainly which parts of it can still be
 * changed, rather than offering a button that fails after the fact. Correcting a
 * day older than the backfill window needs a deliberate-edit path that carries
 * intent, on both sides. That is the next piece of work, and it is named here so
 * the limit reads as a decision rather than as something forgotten.
 */

import { useCallback, useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { TodayResponse } from '@nfc-tags/schemas';
import { loadDay } from '../dashboard';
import type { Fetched } from '../dashboard';
import { colour, space, tabular } from '../theme';

/** The window inside which an entry can still be added by the normal path. */
const BACKFILL_HOURS = 36;

export function DayScreen({ localDate, onBack }: { localDate: string; onBack: () => void }) {
  const [state, setState] = useState<Fetched<TodayResponse>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setState(await loadDay(localDate));
    } finally {
      setLoading(false);
    }
  }, [localDate]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const habits = state.value?.habits ?? [];
  const applicable = habits.filter((habit) => habit.windows.length > 0);
  const done = applicable.filter((habit) =>
    habit.windows.every((window) => window.status === 'satisfied' || window.status === 'skipped'),
  ).length;

  const editable = withinBackfill(localDate, state.value?.day_start);

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Pressable style={styles.back} onPress={onBack}>
        <Text style={styles.backText}>‹ History</Text>
      </Pressable>

      <Text style={styles.title}>{longDate(localDate)}</Text>
      <Text style={styles.subtitle}>
        {applicable.length === 0
          ? 'Nothing applied on this day.'
          : `${done} of ${applicable.length} done`}
      </Text>

      {state.error ? <Text style={styles.warning}>{state.error}</Text> : null}

      {applicable.map((habit) => (
        <View key={habit.habit.key} style={styles.card}>
          <Text style={styles.cardTitle}>
            {habit.habit.icon ? `${habit.habit.icon}  ` : ''}
            {habit.habit.name}
          </Text>
          <Text style={styles.message}>{habit.message}</Text>
          <View style={styles.pips}>
            {habit.windows.map((window) => (
              <View
                key={window.id}
                style={[styles.pip, { backgroundColor: statusColour(window.status) }]}
              />
            ))}
          </View>
        </View>
      ))}

      {applicable.length > 0 ? (
        <Text style={styles.footnote}>
          {editable
            ? `Entries on this day can still be corrected from the habit screen — it is inside the ${BACKFILL_HOURS}-hour backfill window.`
            : `This day is older than the ${BACKFILL_HOURS}-hour backfill window, so entries cannot be added or removed yet. Correcting an older day needs a deliberate-edit path that says "I mean this", which is not built.`}
        </Text>
      ) : null}
    </ScrollView>
  );
}

/**
 * Whether the normal logging path would still accept an entry on this date.
 *
 * Measured from the *end* of the day, which is the latest instant an entry on it
 * could carry — the same bound the engine checks against.
 */
function withinBackfill(localDate: string, dayStart: string | undefined): boolean {
  const [year, month, day] = localDate.split('-').map(Number);
  if (!year || !month || !day) return false;

  const [hour = 0, minute = 0] = (dayStart ?? '00:00').split(':').map(Number);
  const endOfDay = new Date(year, month - 1, day + 1, hour, minute).getTime();

  return Date.now() - endOfDay < BACKFILL_HOURS * 60 * 60 * 1000;
}

function statusColour(status: string): string {
  if (status === 'satisfied') return colour.done;
  if (status === 'skipped') return colour.muted;
  if (status === 'missed') return colour.missed;
  return colour.line;
}

function longDate(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  if (!year || !month || !day) return localDate;
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.sm, paddingBottom: space.xl },
  back: { alignSelf: 'flex-start', paddingVertical: space.xs },
  backText: { color: colour.muted, fontSize: 14 },
  title: { color: colour.text, fontSize: 22, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13, marginTop: -space.xs },
  warning: { color: colour.missed, fontSize: 12 },
  card: {
    backgroundColor: colour.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colour.line,
    padding: 14,
    gap: 6,
  },
  cardTitle: { color: colour.text, fontSize: 14, fontWeight: '600' },
  message: { color: colour.muted, fontSize: 12, ...tabular },
  pips: { flexDirection: 'row', gap: 4, marginTop: 2 },
  pip: { width: 18, height: 6, borderRadius: 3 },
  footnote: { color: colour.dim, fontSize: 11, lineHeight: 16, marginTop: space.sm },
});

/**
 * The habits themselves, as things that can be changed.
 *
 * Everything else in this app shows what a habit *did*. This is the only screen
 * that shows what it *is* — and until now there was no such screen anywhere, so
 * a goal could only be changed by editing a profile file and re-seeding, which
 * mints a new account and leaves every recorded event behind under the old one.
 *
 * Archived habits are listed, quietly, at the bottom. They are not gone: their
 * history is days that happened, and a list that hid them would be a list that
 * cannot explain the events those days hold.
 */

import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Tappable } from '../components/Tappable';
import { loadHabits } from '../dashboard';
import type { StoredHabit } from '../snapshot';
import { colour, space } from '../theme';

export function HabitsScreen({
  onOpen,
  onCreate,
}: {
  onOpen: (habitKey: string) => void;
  onCreate: () => void;
}) {
  const [habits, setHabits] = useState<StoredHabit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loadHabits();
      setHabits(result.value ?? []);
      setError(result.error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const live = habits.filter((habit) => habit.archivedAt === null);
  const archived = habits.filter((habit) => habit.archivedAt !== null);

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Text style={styles.title}>Habits</Text>
      <Text style={styles.subtitle}>Tap one to change what it asks for.</Text>

      {error ? <Text style={styles.warning}>{error}</Text> : null}

      {live.map((habit) => (
        <Tappable key={habit.key} style={styles.card} onPress={() => onOpen(habit.key)}>
          <Text style={styles.cardTitle}>
            {habit.definition.icon ? `${habit.definition.icon}  ` : ''}
            {habit.definition.name}
          </Text>
          <Text style={styles.detail}>{describe(habit)}</Text>
        </Tappable>
      ))}

      {live.length === 0 && !loading ? (
        <Text style={styles.note}>
          Nothing here yet — this phone has not taken a copy from the server.
        </Text>
      ) : null}

      <Tappable style={styles.create} onPress={onCreate}>
        <Text style={styles.createText}>+ New habit</Text>
      </Tappable>

      {archived.length > 0 ? (
        <View style={styles.archived}>
          <Text style={styles.groupTitle}>Archived</Text>
          <Text style={styles.note}>
            Kept, not deleted. Their history is days that happened, and the entries on those days
            would have nothing to point at.
          </Text>
          {archived.map((habit) => (
            <Tappable key={habit.key} style={styles.quiet} onPress={() => onOpen(habit.key)}>
              <Text style={styles.quietTitle}>{habit.definition.name}</Text>
            </Tappable>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

/** One line saying what the habit currently asks for, in its own terms. */
function describe(habit: StoredHabit): string {
  const definition = habit.definition;
  const schedule = definition.schedule as Record<string, unknown>;
  const unit = definition.unit ? ` ${definition.unit}` : '';

  switch (definition.type) {
    case 'count':
      return `${definition.target_value ?? '—'}${unit} a day, in steps of ${definition.step_value ?? '—'}`;
    case 'limit':
      return `No more than ${String(schedule['max_value'] ?? '—')}${unit} a day`;
    case 'deadline':
      return `Once a day, before ${String(schedule['due_at'] ?? '—')}`;
    case 'fixed_times':
      return `At ${(schedule['times'] as string[] | undefined)?.join(', ') ?? '—'}`;
    case 'periodic':
      return `Every ${String(schedule['every_days'] ?? '—')} days`;
    case 'quota':
      return `${String(schedule['target_count'] ?? '—')} times a week`;
  }
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.sm, paddingBottom: space.xl },
  title: { color: colour.text, fontSize: 22, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13, marginTop: -space.xs, marginBottom: space.xs },
  warning: { color: colour.missed, fontSize: 12 },
  card: {
    backgroundColor: colour.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colour.line,
    padding: 14,
    gap: 4,
  },
  cardTitle: { color: colour.text, fontSize: 15, fontWeight: '600' },
  detail: { color: colour.muted, fontSize: 12 },
  create: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colour.line,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: space.sm,
  },
  createText: { color: colour.accent, fontSize: 15, fontWeight: '600' },
  archived: { marginTop: space.xl, gap: space.sm },
  groupTitle: { color: colour.muted, fontSize: 13, fontWeight: '600' },
  quiet: {
    backgroundColor: colour.cardQuiet,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colour.line,
    padding: 12,
  },
  quietTitle: { color: colour.muted, fontSize: 14 },
  note: { color: colour.dim, fontSize: 11, lineHeight: 16 },
});

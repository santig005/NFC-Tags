/**
 * One past day, and what a change to it would mean.
 *
 * Reading a past day is free — the engine rebuilds any date from the log with
 * the same pass that builds today. Writing to one is now *accepted* on both
 * sides: the server stopped vetoing what a device already counted
 * (docs/editing-a-past-day.md §7.1), so the backfill horizon no longer decides
 * whether an entry lands. It decides what the entry is.
 *
 * Inside the horizon, a late entry is an ordinary one — the plan was still
 * expecting it. Past it, the same entry is a person asserting something about a
 * day that has closed, and the record has to say so: it carries the correction
 * envelope and is marked as entered by hand, permanently. That is a difference
 * worth stating before anything is pressed, which is what the footnotes do.
 *
 * The entry controls are still missing — the list this screen would open only
 * answers for today — so the screen says which mode a change would take rather
 * than offering a button that fails after the fact. What *is* here is the goal:
 * editing what a habit asked for from this day onward, which needed no
 * machinery of its own once versions existed (goals-that-evolve §4).
 */

import type { TodayResponse } from '@nfc-tags/schemas';
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Tappable } from '../components/Tappable';
import type { Fetched } from '../dashboard';
import { loadBackfillPolicies, loadDay } from '../dashboard';
import type { BackfillPolicy, DayEditability } from '../day';
import { editabilityOf, noticeShape } from '../day';
import { colour, space, tabular } from '../theme';

export function DayScreen({
  localDate,
  onBack,
  onEditGoal,
  onOpenEntries,
}: {
  localDate: string;
  onBack: () => void;
  /** Opens the habit form with this day as the effective date. */
  onEditGoal: (habitKey: string, effectiveFrom: string) => void;
  /** Opens this habit's entries *for this day*, where they can be corrected. */
  onOpenEntries: (habitKey: string) => void;
}) {
  const [state, setState] = useState<Fetched<TodayResponse>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [policies, setPolicies] = useState<Record<string, BackfillPolicy>>({});
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [day, backfill] = await Promise.all([loadDay(localDate), loadBackfillPolicies()]);
      setState(day);
      setPolicies(backfill);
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

  // The user's own zone and day boundary, taken from the payload that was
  // computed with them — never the device's, which moves when the phone does.
  const zone = {
    timezone: state.value?.timezone ?? 'UTC',
    dayStart: state.value?.day_start ?? '00:00',
  };
  const now = Date.now();

  const modes: Record<string, DayEditability> = Object.fromEntries(
    applicable.map((habit) => [
      habit.habit.key,
      editabilityOf(policies[habit.habit.key] ?? {}, localDate, zone, now),
    ]),
  );
  const notice = noticeShape(Object.values(modes));

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Tappable style={styles.back} onPress={onBack}>
        <Text style={styles.backText}>‹ History</Text>
      </Tappable>

      <Text style={styles.title}>{longDate(localDate)}</Text>
      <Text style={styles.subtitle}>
        {applicable.length === 0
          ? 'Nothing applied on this day.'
          : `${done} of ${applicable.length} done`}
      </Text>

      {state.error ? <Text style={styles.warning}>{state.error}</Text> : null}

      {applicable.map((habit) => (
        <Tappable
          key={habit.habit.key}
          style={styles.card}
          onPress={() => onOpenEntries(habit.habit.key)}
        >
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
          {/* Only when the cards disagree. The decision is per habit — the
              horizon is a property of the habit and is editable up to fourteen
              days — but every habit shares the same 36 hours until somebody
              changes one, and eight cards carrying the identical sentence is a
              screen nobody reads. When they agree it is said once, below. */}
          {notice.perCard ? (
            <Text style={styles.note}>{label(modes[habit.habit.key] ?? 'open')}</Text>
          ) : null}

          {/* §4: editing a past day's goal is the composition of the other two
              pieces and needs no machinery of its own — the same form, with the
              effective date defaulting to this day rather than to today. The
              button names the habit and the day so it reads as the assertion it
              is, rather than as "edit". */}
          <Tappable style={styles.goal} onPress={() => onEditGoal(habit.habit.key, localDate)}>
            <Text style={styles.goalText}>
              Change what {habit.habit.name} asked for, from this day onward
            </Text>
          </Tappable>
        </Tappable>
      ))}

      {applicable.length > 0 ? (
        <Text style={styles.footnote}>
          {notice.shared === null ? '' : `${label(notice.shared)} `}
          {notice.shared === 'correction' ||
          (notice.perCard && Object.values(modes).includes('correction'))
            ? 'Anything added is dated to this day and marked as entered by hand, permanently. '
            : ''}
          Tap a habit to add or remove entries on this day.
        </Text>
      ) : null}
    </ScrollView>
  );
}

/**
 * The card's own answer, in as few words as will carry it.
 *
 * Saying it before there is a button is the point: a correction is permanent in
 * the record, and somebody who finds that out afterwards has been told too late.
 */
function label(mode: DayEditability): string {
  if (mode === 'not-yet') return 'Not yet — this day has not happened.';
  if (mode === 'correction')
    return 'Past its backfill window — a change here would be a correction.';
  return 'Still inside its backfill window.';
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
  note: { color: colour.dim, fontSize: 11, lineHeight: 16, marginTop: 2 },
  goal: { paddingTop: space.xs },
  goalText: { color: colour.accent, fontSize: 12 },
  footnote: { color: colour.dim, fontSize: 11, lineHeight: 16, marginTop: space.sm },
});

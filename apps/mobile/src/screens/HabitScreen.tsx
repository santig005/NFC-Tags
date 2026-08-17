/**
 * One habit, and the day's entries as things that can be taken back.
 *
 * This is where the undo finally has a surface. Both halves have existed and
 * been tested for weeks — the server reverses and recomputes, the queue knows
 * the difference between dropping an entry it still holds and reversing one the
 * server already has — and neither was reachable from a phone.
 *
 * Voided entries stay on the list, struck through. Hiding them would make this
 * the only place in the app that erases evidence, and the server deliberately
 * flags them rather than filtering them out.
 */

import type { EventEntry, TodayHabit } from '@nfc-tags/schemas';
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { DayStrip } from '../components/DayStrip';
import { Tappable } from '../components/Tappable';
import { loadDay, loadEntries, loadToday, logCorrection, logManual, undoEntry } from '../dashboard';
import type { Axis } from '../day';
import { axisReference, clockOf, dayAxis, paceOf } from '../day';
import { announce, notify } from '../notice';
import { colour, space, tabular } from '../theme';

export function HabitScreen({
  habitKey,
  onBack,
  localDate,
}: {
  habitKey: string;
  onBack: () => void;
  /**
   * The day being edited. Absent means today.
   *
   * This screen used to answer only for today, which made it the reason a past
   * day had no way to add or remove an entry: the plumbing for a correction has
   * existed since the envelope landed, and there was simply no list to press.
   */
  localDate?: string;
}) {
  const [entry, setEntry] = useState<TodayHabit | null>(null);
  // Taken from the whole day rather than from this habit, so the same window
  // sits in the same place here as it did on the card that led here.
  const [axis, setAxis] = useState<Axis | null>(null);
  const [entries, setEntries] = useState<EventEntry[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [today, day] = await Promise.all([
        localDate === undefined ? loadToday() : loadDay(localDate),
        loadEntries(habitKey, localDate),
      ]);
      setEntry(today.value?.habits.find((row) => row.habit.key === habitKey) ?? null);
      setAxis(dayAxis(today.value, axisReference(today.value, Date.now())));
      setEntries(day.value ?? []);
      setNotice(day.error ?? today.error ?? null);
    } finally {
      setLoading(false);
    }
  }, [habitKey, localDate]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * §1.3 and §1.4. This had no `catch`, so a rejection cleared `busy` and showed
   * nothing at all; and it flattened an error and a confirmation into one grey
   * string, so "Not set up yet" and "Water recorded" were the same sentence in
   * the same slot. The tone now travels with the text, and it is drawn once at
   * the bottom of the app rather than wherever this screen happens to be scrolled
   * to.
   */
  const act = useCallback(
    async (run: () => Promise<{ synced: boolean; message?: string; error?: string }>) => {
      setBusy(true);
      try {
        announce(await run(), 'Saved');
        await refresh();
      } catch (cause) {
        notify('error', cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const custom = Number(amount.replace(',', '.'));
  const customValid = amount.trim() !== '' && Number.isFinite(custom) && custom > 0;

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Tappable style={styles.back} onPress={onBack}>
        <Text style={styles.backText}>{localDate === undefined ? '‹ Today' : '‹ Back'}</Text>
      </Tappable>

      <View style={styles.head}>
        <Text style={styles.title}>
          {entry?.habit.icon ? `${entry.habit.icon}  ` : ''}
          {entry?.habit.name ?? habitKey}
        </Text>
        {entry && entry.streak_days > 0 ? (
          <Text style={styles.streak}>🔥 {entry.streak_days}</Text>
        ) : null}
      </View>

      {entry ? (
        <>
          <Text style={styles.message}>{entry.message}</Text>
          <DayStrip
            windows={entry.windows}
            now={Date.now()}
            axis={axis}
            pace={paceOf(entry, Date.now())}
            showEnds
            height={11}
          />
        </>
      ) : null}

      <View style={styles.actions}>
        <Tappable
          style={[styles.primary, busy ? styles.busy : null]}
          disabled={busy}
          onPress={() =>
            void act(() =>
              localDate === undefined ? logManual(habitKey) : logCorrection(habitKey, localDate),
            )
          }
        >
          <Text style={styles.primaryText}>{busy ? '…' : 'Log one'}</Text>
        </Tappable>

        <TextInput
          style={styles.amount}
          value={amount}
          onChangeText={setAmount}
          placeholder="other"
          placeholderTextColor={colour.dim}
          keyboardType="numeric"
          inputMode="decimal"
        />
        <Tappable
          style={[styles.secondary, customValid && !busy ? null : styles.busy]}
          disabled={!customValid || busy}
          onPress={() =>
            void act(async () => {
              // The same gesture, a different record. On a past day it always
              // carries the envelope — that is not a caller's choice, because
              // omitting it is the permissive path and would lose the mark.
              const outcome =
                localDate === undefined
                  ? await logManual(habitKey, custom)
                  : await logCorrection(habitKey, localDate, custom);
              setAmount('');
              return outcome;
            })
          }
        >
          <Text style={styles.secondaryText}>Add</Text>
        </Tappable>
      </View>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Text style={styles.sectionTitle}>
        {dayLabel(localDate)} · {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
      </Text>

      {entries.length === 0 && !loading ? (
        <Text style={styles.empty}>
          Nothing logged {localDate === undefined ? 'today' : 'that day'}.
        </Text>
      ) : null}

      {entries.map((row) => (
        <Entry
          key={row.client_event_id}
          entry={row}
          busy={busy}
          onUndo={() => void act(() => undoEntry(row.client_event_id))}
        />
      ))}
    </ScrollView>
  );
}

function Entry({ entry, busy, onUndo }: { entry: EventEntry; busy: boolean; onUndo: () => void }) {
  const gone = entry.voided;

  return (
    <View style={styles.entry}>
      <Text style={[styles.when, gone ? styles.struck : null]}>
        {clockOf(Date.parse(entry.occurred_at))}
      </Text>
      <Text style={[styles.what, gone ? styles.struck : null]}>
        {formatQuantity(entry.value, entry.unit ?? null)}
      </Text>
      <Text style={[styles.source, gone ? styles.sourceGone : null]}>
        {gone ? 'undone' : entry.source}
      </Text>
      <View style={styles.spacer} />
      {gone ? null : (
        <Tappable disabled={busy} onPress={onUndo} hitSlop={12}>
          <Text style={styles.remove}>×</Text>
        </Tappable>
      )}
    </View>
  );
}

/**
 * §1.9: this heading said "Today" while showing 3 March, hardcoded and never
 * reading `localDate` — on the screen where entries get deleted, under a title
 * naming a different day.
 */
function dayLabel(localDate: string | undefined): string {
  if (localDate === undefined) return 'Today';

  const [year, month, day] = localDate.split('-').map(Number);
  if (!year || !month || !day) return localDate;
  // Built as a local date rather than parsed as an instant, so it cannot land on
  // the previous day in a negative offset.
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
  });
}

function formatQuantity(value: number, unit: string | null): string {
  if (unit === 'ml' && value >= 1000) return `${trim(value / 1000)} L`;
  return unit ? `${trim(value)} ${unit}` : trim(value);
}

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl },

  back: { alignSelf: 'flex-start', paddingVertical: space.xs },
  backText: { color: colour.muted, fontSize: 14 },

  head: { flexDirection: 'row', alignItems: 'baseline', gap: space.sm },
  title: { color: colour.text, fontSize: 22, fontWeight: '600', flex: 1 },
  streak: { color: colour.dim, fontSize: 12, ...tabular },
  message: { color: colour.text, fontSize: 15, marginTop: -space.xs },

  actions: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  primary: {
    backgroundColor: colour.accent,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  primaryText: { color: colour.accentInk, fontSize: 13, fontWeight: '700' },
  amount: {
    flex: 1,
    backgroundColor: colour.ground,
    borderWidth: 1,
    borderColor: colour.line,
    borderRadius: 8,
    color: colour.text,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 13,
    ...tabular,
  },
  secondary: {
    borderWidth: 1,
    borderColor: colour.line,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  secondaryText: { color: colour.muted, fontSize: 12.5, fontWeight: '600' },
  busy: { opacity: 0.4 },

  notice: { color: colour.muted, fontSize: 12.5, lineHeight: 18 },

  sectionTitle: {
    color: colour.dim,
    fontSize: 10.5,
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginTop: space.sm,
  },
  empty: { color: colour.dim, fontSize: 13 },

  entry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#1d2026',
  },
  when: { color: colour.muted, fontSize: 13, width: 46, ...tabular },
  what: { color: colour.text, fontSize: 13, fontWeight: '600' },
  struck: { color: colour.dim, textDecorationLine: 'line-through' },
  source: {
    color: colour.dim,
    fontSize: 9.5,
    letterSpacing: 0.7,
    textTransform: 'uppercase',
    borderWidth: 1,
    borderColor: colour.line,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  sourceGone: { color: colour.missed, borderColor: '#43302f' },
  spacer: { flex: 1 },
  remove: { color: colour.dim, fontSize: 20, paddingHorizontal: space.xs },
});

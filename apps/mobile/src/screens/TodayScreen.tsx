/**
 * The first thing the app shows, and the only screen that has to work in two
 * seconds without being read.
 *
 * Three decisions carry it. The headline is a sentence about the day rather
 * than a number about a habit. The cards are ordered by what needs attention,
 * so scanning downwards is the same as descending priority and what is finished
 * shrinks to a line. And every open card carries its own action with the amount
 * already filled in, because a dashboard you can only read is a report.
 */

import type { TodayHabit } from '@nfc-tags/schemas';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { DayStrip } from '../components/DayStrip';
import { Tappable } from '../components/Tappable';
import type { Fetched } from '../dashboard';
import { loadToday, logManual } from '../dashboard';
import type { Axis, DayEntry, DayNotice, HabitState } from '../day';
import {
  clockOf,
  dayAxis,
  fillOf,
  freshnessOf,
  noticeFor,
  paceOf,
  stripSaysSomething,
  summariseDay,
  untilLabel,
} from '../day';
import { announce, notify } from '../notice';
import { colour, space, tabular } from '../theme';

export function TodayScreen({ onOpenHabit }: { onOpenHabit: (habitKey: string) => void }) {
  const [state, setState] = useState<Fetched<Awaited<ReturnType<typeof loadToday>>['value']>>({
    value: null,
    fetchedAt: null,
    stale: false,
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setState(await loadToday());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * A tick, so the screen is about now rather than about whenever it rendered.
   *
   * `now` is read during render and nothing was causing a re-render, so a
   * dashboard left open showed deadlines counting down from a frozen moment and
   * never noticed the day turning over underneath it.
   */
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((count) => count + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Coming back to the app is the cheapest and most reliable moment to sync —
  // no background work, no permissions, and it is when someone is looking.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') void refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  /**
   * §1.3: this used to be `try/finally` with no `catch`, invoked as `void log()`.
   * `logManual` genuinely can reject, and when it did the `finally` cleared
   * `busy`, the pill returned to normal, nothing was shown and nothing had
   * changed — a failure with no symptom at all.
   */
  const log = useCallback(
    async (entry: TodayHabit) => {
      setBusy(entry.habit.key);
      try {
        announce(await logManual(entry.habit.key), `${entry.habit.name} recorded`);
        await refresh();
      } catch (cause) {
        notify('error', cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const now = Date.now();
  const day = summariseDay(state.value, now);
  // One ruler for every card, so the rows can be read against each other.
  const axis = dayAxis(state.value, now);
  const freshness = freshnessOf(state, now);

  /**
   * Refetch once when the day turns over, and only once.
   *
   * Guarded by the day it already reacted to rather than by a boolean: with the
   * server unreachable the refresh fails and the payload stays out of date, and
   * an unguarded effect would retry on every tick forever.
   */
  const rolledOverFor = useRef<string | null>(null);
  useEffect(() => {
    if (!freshness.outOfDate) return;
    if (rolledOverFor.current === freshness.today) return;
    rolledOverFor.current = freshness.today;
    void refresh();
  }, [freshness.outOfDate, freshness.today, refresh]);

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Headline date={state.value?.local_date ?? null} day={day} notice={noticeFor(freshness)} />

      {day.entries.length === 0 && !loading ? (
        <Text style={styles.empty}>
          {state.error ?? 'No habits yet. Create one in Settings and pull to refresh.'}
        </Text>
      ) : null}

      {day.entries
        .filter((row) => row.state !== 'done' && row.state !== 'none')
        .map((row) => (
          <OpenCard
            key={row.entry.habit.key}
            row={row}
            now={now}
            axis={axis}
            busy={busy === row.entry.habit.key}
            onLog={() => void log(row.entry)}
            onOpen={() => onOpenHabit(row.entry.habit.key)}
          />
        ))}

      <Settled rows={day.entries.filter((row) => row.state === 'done')} onOpen={onOpenHabit} />
      <NotToday rows={day.entries.filter((row) => row.state === 'none')} />
    </ScrollView>
  );
}

function Headline({
  date,
  day,
  notice,
}: {
  date: string | null;
  day: ReturnType<typeof summariseDay>;
  notice: DayNotice;
}) {
  const otherDay = notice?.kind === 'other-day';

  return (
    <View style={styles.headlineBlock}>
      {otherDay ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            These are {longDate(notice.showing)}&apos;s numbers. Today has not loaded — the server
            cannot be reached.
          </Text>
        </View>
      ) : null}

      <Text style={styles.kicker}>{date ? longDate(date) : ' '}</Text>
      <Text style={styles.headline}>
        {day.done}
        <Text style={styles.headlineQuiet}> of {day.applicable} done</Text>
      </Text>

      {/*
        Suppressed when the payload is another day's. "2 behind" and "next closes
        16:00" are measured against *now*, so on yesterday's data they are not
        stale — they are false. How much was done that day survives, because that
        is a fact about the day rather than about the moment.
      */}
      {otherDay ? null : (
        <Text style={styles.subline}>
          {day.behind > 0 ? <Text style={styles.sublineHot}>{day.behind} behind</Text> : null}
          {day.behind > 0 && day.nextDueAt !== null ? ' · ' : ''}
          {day.nextDueAt === null ? null : `next closes ${clockOf(day.nextDueAt)}`}
          {day.behind === 0 && day.nextDueAt === null && day.applicable > 0
            ? 'nothing left today'
            : ''}
        </Text>
      )}

      {/*
        One tick per habit — and the tick is that habit's day. The part that is
        done is green; what is left carries the colour of how it is going.

        Which is what lets a mark show progress without spending a second mark on
        it. The headline can only say done or not done about a whole habit, so
        eight hundred millilitres of two litres read as nothing; here it is a
        tick that is two fifths green and three fifths amber. A habit with
        nothing to divide is 0% or 100% green and looks exactly as it did.
      */}
      <View style={styles.ribbon}>
        {day.entries
          .filter((row) => row.state !== 'none')
          .map((row) => (
            <View
              key={row.entry.habit.key}
              style={[styles.tick, { backgroundColor: tickColour(row.state) }]}
            >
              <View style={[styles.tickDone, { width: `${fillOf(row.entry) * 100}%` }]} />
            </View>
          ))}
      </View>

      {notice?.kind === 'copy' ? (
        <Text style={styles.stale}>
          Server unreachable — showing today&apos;s copy from {clockOf(notice.fetchedAt)}
        </Text>
      ) : null}
    </View>
  );
}

function OpenCard({
  row,
  now,
  axis,
  busy,
  onLog,
  onOpen,
}: {
  row: DayEntry;
  now: number;
  axis: Axis | null;
  busy: boolean;
  onLog: () => void;
  onOpen: () => void;
}) {
  const { entry, state } = row;
  const attention = state === 'behind' || state === 'missed';
  const edge = edgeColour(state);
  const pace = paceOf(entry, now);

  return (
    <Tappable
      style={[
        styles.card,
        attention ? styles.cardAttention : null,
        // The state, on the card that owns it. An outline said "this one" and
        // nothing more — `behind` and `missed` drew the same amber ring, so the
        // one distinction worth making on this screen was the one it could not
        // make. An edge can hold a colour, and the edge is where the eye already
        // is: down the left of a list it reads as a column without anybody
        // reading a word of it.
        //
        // Replacing the ring rather than joining it, deliberately. Two marks for
        // one fact is how a screen stops being scannable.
        edge === null ? null : { borderLeftColor: edge },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${entry.habit.name}. ${entry.message}`}
      onPress={onOpen}
    >
      <View style={styles.cardTop}>
        {entry.habit.icon ? <Text style={styles.glyph}>{entry.habit.icon}</Text> : null}
        <Text style={styles.name}>{entry.habit.name}</Text>
        {entry.streak_days > 0 ? <Text style={styles.streak}>🔥 {entry.streak_days}</Text> : null}
      </View>

      {/* The server's sentence, verbatim. The app adds a colour and nothing else. */}
      <Text style={[styles.message, messageStyle(state)]}>{entry.message}</Text>

      {stripSaysSomething(entry.windows, axis) ? (
        <DayStrip windows={entry.windows} now={now} axis={axis} pace={pace} />
      ) : null}

      <View style={styles.actions}>
        <Text style={styles.until}>
          {/*
            What the pace is, where the eye already goes for the deadline. The
            strip's band says since when; this says how much, which is the half
            a picture cannot carry.
          */}
          {pace && pace.behindBy > 0 ? (
            <Text style={styles.behind}>{formatQuantity(pace.behindBy, pace.unit)} behind · </Text>
          ) : null}
          {entry.progress.next_due_at === null
            ? ' '
            : untilLabel(Date.parse(entry.progress.next_due_at), now)}
        </Text>
        <Tappable
          style={[styles.pill, busy ? styles.pillBusy : null]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Log ${entry.habit.name}`}
          onPress={onLog}
        >
          <Text style={styles.pillText}>{busy ? '…' : logLabel(entry)}</Text>
        </Tappable>
      </View>
    </Tappable>
  );
}

function Settled({ rows, onOpen }: { rows: DayEntry[]; onOpen: (key: string) => void }) {
  if (rows.length === 0) return null;

  return (
    <View style={styles.group}>
      <Text style={styles.groupTitle}>Done today</Text>
      {rows.map((row) => (
        <Tappable
          key={row.entry.habit.key}
          style={[styles.card, styles.cardQuiet]}
          accessibilityRole="button"
          accessibilityLabel={`${row.entry.habit.name}, done`}
          onPress={() => onOpen(row.entry.habit.key)}
        >
          <View style={styles.cardTop}>
            {row.entry.habit.icon ? <Text style={styles.glyph}>{row.entry.habit.icon}</Text> : null}
            <Text style={styles.nameQuiet}>{row.entry.habit.name}</Text>
            {row.entry.streak_days > 0 ? (
              <Text style={styles.streak}>🔥 {row.entry.streak_days}</Text>
            ) : null}
          </View>
        </Tappable>
      ))}
    </View>
  );
}

function NotToday({ rows }: { rows: DayEntry[] }) {
  if (rows.length === 0) return null;

  return (
    <Text style={styles.notToday}>
      Not today: {rows.map((row) => row.entry.habit.name).join(', ')}
    </Text>
  );
}

/** The action says what it will record, so pressing it is never a guess. */
function logLabel(entry: TodayHabit): string {
  const step = stepOf(entry);
  if (step === null) return 'Log it';
  return `+ ${formatQuantity(step, entry.progress.unit)}`;
}

/**
 * What one press is worth: the amount a single window still expects. It comes
 * from the windows rather than from a habit field the dashboard is not given,
 * which also makes it right for a habit whose portions are not uniform.
 */
function stepOf(entry: TodayHabit): number | null {
  const pending = entry.windows.find((window) => window.status === 'pending');
  if (!pending || pending.expected_value === null) return null;
  return Math.round((pending.expected_value - pending.filled_value) * 1e6) / 1e6;
}

function formatQuantity(value: number, unit: string | null): string {
  if (unit === 'ml' && value >= 1000) return `${trim(value / 1000)} L`;
  return unit ? `${trim(value)} ${unit}` : trim(value);
}

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function longDate(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  if (!year || !month || !day) return localDate;
  // Constructed as a local date rather than parsed as an instant, so it cannot
  // land on the previous day in a negative offset.
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
}

/**
 * The colour of a card's left edge, or null for a card with nothing to say.
 *
 * `open` gets no edge on purpose. Most cards are open most of the day, and a
 * column of grey bars would add weight to the screen while carrying no
 * information — the same rule the calendar follows when it draws a day with no
 * record as neither a success nor a failure.
 *
 * `done` never reaches here: a settled habit is rendered by the quiet card in
 * the section below, which is already grey.
 *
 * The colour is never the only thing saying this. Every card whose edge is lit
 * also says it in words — "800 ml behind", "0 logged" in red — because a 4dp bar
 * is not a signal somebody who cannot separate amber from red can read.
 */
function edgeColour(state: HabitState): string | null {
  if (state === 'behind') return colour.behind;
  if (state === 'missed') return colour.missed;
  return null;
}

function tickColour(state: HabitState): string {
  if (state === 'done') return colour.done;
  if (state === 'behind') return colour.behind;
  if (state === 'missed') return colour.missed;
  return colour.line;
}

function messageStyle(state: HabitState) {
  if (state === 'behind') return { color: colour.behind };
  if (state === 'missed') return { color: colour.missed };
  return { color: colour.text };
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl },

  headlineBlock: { gap: space.xs },
  kicker: { color: colour.muted, fontSize: 12 },
  headline: { color: colour.text, fontSize: 30, fontWeight: '600', letterSpacing: -0.5 },
  headlineQuiet: { color: colour.dim, fontSize: 30, fontWeight: '400' },
  subline: { color: colour.muted, fontSize: 13 },
  sublineHot: { color: colour.behind, fontWeight: '600' },
  ribbon: { flexDirection: 'row', gap: 3, marginTop: space.xs },
  tick: { flex: 1, height: 4, borderRadius: 2, overflow: 'hidden' },
  tickDone: { height: '100%', backgroundColor: colour.done },
  stale: { color: colour.dim, fontSize: 11, marginTop: space.xs },
  // Loud on purpose. The previous version of this was a dim footnote, and a dim
  // footnote is exactly how eighteen hours of wrong numbers went unnoticed.
  banner: {
    backgroundColor: '#3a2a10',
    borderColor: colour.behind,
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginBottom: space.sm,
  },
  bannerText: { color: '#f0c987', fontSize: 12, lineHeight: 17 },

  empty: { color: colour.muted, fontSize: 14, lineHeight: 20 },

  card: {
    backgroundColor: colour.card,
    borderRadius: 13,
    padding: 13,
    gap: 9,
    borderWidth: 1,
    borderColor: colour.line,
    /**
     * Carried by every card, lit by a few.
     *
     * Widening the edge only on the cards that have a colour moved their
     * contents three pixels right, so the urgent cards sat indented from the
     * calm ones — in a list read down its left side, which is the one thing the
     * edge exists to make readable. Every card reserves the width instead, and
     * an unlit one fills it with the colour its border already is.
     */
    borderLeftWidth: 4,
  },
  cardAttention: { backgroundColor: colour.cardAttention },
  cardQuiet: { backgroundColor: colour.cardQuiet, paddingVertical: 11, gap: 0 },

  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  glyph: { fontSize: 17 },
  name: { color: colour.text, fontSize: 15, fontWeight: '600', flex: 1 },
  nameQuiet: { color: colour.muted, fontSize: 14, fontWeight: '500', flex: 1 },
  streak: { color: colour.dim, fontSize: 11, ...tabular },
  message: { fontSize: 13 },

  actions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  until: { color: colour.muted, fontSize: 11, ...tabular },
  behind: { color: colour.behind, fontWeight: '600' },
  pill: {
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  pillBusy: { opacity: 0.5 },
  pillText: { color: colour.accent, fontSize: 12.5, fontWeight: '600' },

  group: { gap: space.sm, marginTop: space.sm },
  groupTitle: {
    color: colour.dim,
    fontSize: 10.5,
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  notToday: { color: colour.dim, fontSize: 11.5, marginTop: space.xs },
});

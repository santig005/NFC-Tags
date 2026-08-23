/**
 * The part of the screen that makes a tap real.
 *
 * Two states and they are genuinely different: not set up, where the only useful
 * thing to show is the two fields; and set up, where what matters is how many
 * taps the server does not have yet.
 *
 * Syncing runs on mount and whenever the app comes back to the foreground, which
 * is the cheap half of the `WorkManager` staging decision — no native code, and
 * it covers the case that actually happens, which is opening the app after
 * tapping. The periodic job is the other half and comes later.
 */

import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, AppState, StyleSheet, Text, TextInput, View } from 'react-native';
import { ensureBackgroundSync } from './background';
import { Tappable } from './components/Tappable';
import { ensureNotificationPermission } from './permissions';
import type { Settings } from './settings';
import { readSettings, writeSettings } from './settings';
import type { SyncOutcome } from './sync';
import { database, syncNow } from './sync';

type Phase = 'loading' | 'setup' | 'ready';

export function SyncPanel({ onChanged }: { onChanged?: () => void }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [baseUrl, setBaseUrl] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SyncOutcome | null>(null);
  const [pending, setPending] = useState(0);

  /**
   * `asked` is true only when a person made this happen.
   *
   * It is what lets a run past a backoff the queue is still holding. Opening
   * the screen and returning to the foreground are not answers to "is the
   * server up now?", and treating them as one would retry a dead laptop on
   * every glance at the app.
   */
  const sync = useCallback(
    async (asked = false) => {
      setBusy(true);
      try {
        const result = await syncNow({ asked });
        setOutcome(result);
        setPending(result.remaining);
        onChanged?.();
      } catch (cause) {
        // Reaching here means the database itself failed, not the network — the
        // queue swallows connectivity by design. Worth showing rather than hiding.
        setOutcome({
          ingest: { ingested: 0, unreadable: [], unattributed: 0 },
          sent: 0,
          rejected: 0,
          remaining: pending,
          messages: [],
          stalled: 0,
          reminders: { scheduled: 0, cancelled: 0, unchanged: 0 },
          error: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        setBusy(false);
      }
    },
    [onChanged, pending],
  );

  const load = useCallback(async () => {
    // Both are best-effort and neither gates the app: a refused notification
    // costs the confirmation, and a refused background job costs promptness.
    void ensureNotificationPermission();
    void ensureBackgroundSync();

    const existing = await readSettings(await database());
    if (existing) {
      setBaseUrl(existing.baseUrl);
      setToken(existing.token);
      setPhase('ready');
      await sync();
    } else {
      setPhase('setup');
    }
  }, [sync]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  // Coming back to the foreground is the moment a tap most often needs sending:
  // the sticker was tapped, the browser was never involved, and this is the
  // first time JavaScript has run since.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && phase === 'ready') void sync();
    });
    return () => subscription.remove();
  }, [phase, sync]);

  const save = useCallback(async () => {
    const settings: Settings = { baseUrl, token };
    await writeSettings(await database(), settings);
    setPhase('ready');
    // Asked, and pointedly so: changing the address is what somebody does when
    // the reason for the backoff was that the address was wrong.
    await sync(true);
  }, [baseUrl, token, sync]);

  if (phase === 'loading') {
    return (
      <View style={styles.card}>
        <ActivityIndicator color="#8ab4f8" />
      </View>
    );
  }

  if (phase === 'setup') {
    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Point this app at your server</Text>
        <Text style={styles.hint}>
          The origin only, no path. A device token comes from `pnpm seed` or `pnpm pair` and is
          printed once.
        </Text>

        <TextInput
          style={styles.input}
          value={baseUrl}
          onChangeText={setBaseUrl}
          placeholder="http://192.168.1.10:8787"
          placeholderTextColor="#5c6167"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <TextInput
          style={styles.input}
          value={token}
          onChangeText={setToken}
          placeholder="device token"
          placeholderTextColor="#5c6167"
          autoCapitalize="none"
          autoCorrect={false}
        />

        <Tappable
          style={[styles.button, !baseUrl || !token ? styles.buttonDisabled : null]}
          disabled={!baseUrl || !token}
          onPress={() => void save()}
        >
          <Text style={styles.buttonText}>Save and sync</Text>
        </Tappable>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>
        {headline(pending, outcome?.snapshot?.localOnly ?? 0, outcome?.stalled ?? 0)}
      </Text>
      <Text style={styles.hint}>{baseUrl}</Text>

      {outcome ? <Outcome outcome={outcome} /> : null}

      <Tappable style={styles.button} disabled={busy} onPress={() => void sync(true)}>
        <Text style={styles.buttonText}>{busy ? 'Syncing…' : 'Sync now'}</Text>
      </Tappable>
      <Tappable style={styles.link} onPress={() => setPhase('setup')}>
        <Text style={styles.linkText}>Change server or token</Text>
      </Tappable>
    </View>
  );
}

function Outcome({ outcome }: { outcome: SyncOutcome }) {
  return (
    <View style={styles.outcome}>
      {outcome.ingest.ingested > 0 ? (
        <Text style={styles.hint}>
          {outcome.ingest.ingested} tap{outcome.ingest.ingested === 1 ? '' : 's'} taken from the
          spool
        </Text>
      ) : null}

      {outcome.messages.map((message, index) => (
        // The server's own sentence, displayed verbatim — the same one every
        // other client shows for the same tap.
        <Text key={`${index}-${message}`} style={styles.message}>
          {message}
        </Text>
      ))}

      {outcome.rejected > 0 ? (
        <Text style={styles.warning}>
          {outcome.rejected} refused by the server. An unbound sticker looks like this.
        </Text>
      ) : null}

      {/*
        The local copy of what the engine will run on. Shown because it is the
        only visible sign that phase 1 of moving-the-engine did anything: nothing
        on screen reads these tables yet, so without this line a working import
        and a silently failing one look identical.
      */}
      {outcome.snapshot ? (
        <Text style={styles.hint}>
          Local copy: {outcome.snapshot.habits} habit
          {outcome.snapshot.habits === 1 ? '' : 's'}, {outcome.snapshot.events} entr
          {outcome.snapshot.events === 1 ? 'y' : 'ies'}
          {outcome.snapshot.localOnly > 0
            ? ` · ${outcome.snapshot.localOnly} the server does not have`
            : ''}
        </Text>
      ) : null}

      {/*
        The only visible sign that a reminder was registered at all.

        An alarm is held by the system and fires hours later with nothing
        running to watch it, so the difference between "planned nothing today"
        and "the platform refused every one" is otherwise invisible until an
        evening passes without a nudge. Says the whole set rather than the
        change, because "0 scheduled" on an unchanged plan reads as failure.
      */}
      <Text style={styles.hint}>
        {reminderCount(outcome.reminders) === 0
          ? 'No reminders due for the rest of today.'
          : `${reminderCount(outcome.reminders)} reminder${
              reminderCount(outcome.reminders) === 1 ? '' : 's'
            } set for the rest of today.`}
      </Text>

      {outcome.ingest.unattributed > 0 ? (
        <Text style={styles.warning}>
          {outcome.ingest.unattributed} tap{outcome.ingest.unattributed === 1 ? '' : 's'} from a
          sticker this phone does not know yet — queued, and counted once the server answers.
        </Text>
      ) : null}

      {outcome.ingest.unreadable.length > 0 ? (
        <Text style={styles.warning}>
          Unreadable spool files: {outcome.ingest.unreadable.join(', ')}
        </Text>
      ) : null}

      {outcome.error ? <Text style={styles.warning}>{outcome.error}</Text> : null}

      {outcome.stalled > 0 ? (
        <Text style={styles.warning}>
          {outcome.stalled}{' '}
          {outcome.stalled === 1 ? 'entry the server has' : 'entries the server has'} never heard.
          This phone stopped retrying them; the next sync tries again.
        </Text>
      ) : null}

      {outcome.resumed ? (
        <Text style={styles.hint}>
          {outcome.resumed} put back into the queue after this phone had given up on{' '}
          {outcome.resumed === 1 ? 'it' : 'them'}.
        </Text>
      ) : null}

      {outcome.stalledBecause ? (
        <Text style={styles.warning}>
          {outcome.retryAt ? 'Last try: ' : 'Not moving: '}
          {outcome.stalledBecause}
        </Text>
      ) : null}

      {outcome.retryAt ? (
        <Text style={styles.hint}>
          Nothing was tried this time — waiting until {clockOf(outcome.retryAt)}. "Sync now" does
          not wait.
        </Text>
      ) : null}
    </View>
  );
}

/**
 * One sentence that cannot contradict the line under it.
 *
 * The title used to read the queue and the detail line used to read the log, so
 * "Everything is on the server" sat directly above "3 not on the server yet" —
 * both true by their own definition, which is the definition of a bad pair.
 * They are ordered here instead, worst first, and every one of them is about the
 * same question: is there anything this device knows that the server does not.
 */
/**
 * What is registered now, which is what a person wants to know.
 *
 * Not `scheduled`, which counts only what *changed* this run — an unchanged
 * plan would report zero and read as the feature having stopped working.
 */
/** A wall clock, because "in 27 minutes" is a number nobody can plan around. */
function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function reminderCount(refresh: SyncOutcome['reminders']): number {
  return refresh.scheduled + refresh.unchanged;
}

function headline(pending: number, localOnly: number, stalled: number): string {
  if (pending > 0) return `${pending} tap${pending === 1 ? '' : 's'} waiting`;
  if (stalled > 0) {
    return `${stalled} ${stalled === 1 ? 'entry' : 'entries'} the server never heard`;
  }
  if (localOnly > 0) {
    return `${localOnly} ${localOnly === 1 ? 'entry' : 'entries'} only on this phone`;
  }
  return 'Everything is on the server';
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#181a1f',
    borderRadius: 12,
    padding: 14,
    gap: 8,
    borderWidth: 1,
    borderColor: '#23262c',
  },
  cardTitle: { color: '#f5f6f7', fontSize: 15, fontWeight: '600' },
  hint: { color: '#7e858c', fontSize: 11, lineHeight: 16 },
  input: {
    backgroundColor: '#101114',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b2f36',
    color: '#f5f6f7',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
  },
  outcome: { gap: 4 },
  message: { color: '#81c995', fontSize: 13, lineHeight: 18 },
  warning: { color: '#f28b82', fontSize: 12, lineHeight: 16 },
  button: {
    marginTop: 4,
    backgroundColor: '#8ab4f8',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.4 },
  buttonText: { color: '#101114', fontSize: 13, fontWeight: '700' },
  link: { alignItems: 'center', paddingVertical: 6 },
  linkText: { color: '#7e858c', fontSize: 12 },
});

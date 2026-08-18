/**
 * The tap stopwatch, kept and moved.
 *
 * It answers one question nothing but a physical phone can answer, and it has
 * already answered it once — 109 ms perceived on a Pixel 9a. It stays because
 * the question comes back every time the startup path changes:
 * `expo-notifications` and `WorkManager` both add startup `ContentProvider`s,
 * and today's number is a floor rather than a final cost.
 *
 * What it stops being is the front page. Medians and `attachBaseContext` are
 * the right thing to show an engineer holding a phone against a sticker, and
 * the wrong thing to show someone opening the app to find out about their day.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { NavigationPanel } from '../components/NavigationPanel';
import { Tappable } from '../components/Tappable';
import { TracePanel } from '../components/TracePanel';
import type { MetricRecord, Summary } from '../marks';
import { byMostRecent, medianOf, summarise } from '../marks';
import { EngineSpikePanel } from '../spikes/EngineSpikePanel';
import { clearSamples, pendingSpoolCount, readSamples } from '../spool';
import { colour, space, tabular } from '../theme';

/** Agreed before measuring, so the number arrives as a verdict and not a debate. */
const PERCEIVED_BUDGET_MS = 300;

export function DiagnosticsScreen({ onBack }: { onBack: () => void }) {
  const [records, setRecords] = useState<MetricRecord[]>([]);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [pending, setPending] = useState(0);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { records: read, unreadable: broken } = await readSamples();
      setRecords(byMostRecent(read));
      setUnreadable(broken);
      setPending(pendingSpoolCount());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const cold = records.filter((record) => summarise(record).cold);
  const warm = records.filter((record) => !summarise(record).cold);

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
    >
      <Tappable style={styles.back} onPress={onBack}>
        <Text style={styles.backText}>‹ Settings</Text>
      </Tappable>

      <TracePanel />
      <NavigationPanel />

      <EngineSpikePanel />

      <Text style={styles.title}>Tap stopwatch</Text>
      <Text style={styles.subtitle}>
        {records.length} sample{records.length === 1 ? '' : 's'} · {cold.length} cold ·{' '}
        {warm.length} warm · {pending} tap{pending === 1 ? '' : 's'} in the spool
      </Text>

      {records.length === 0 && !loading ? (
        <Text style={styles.empty}>
          Nothing recorded yet. Force-stop the app, tap a sticker, then reopen this screen. A tap
          with the app already running is a warm run.
        </Text>
      ) : null}

      <Medians
        label="Cold runs"
        records={cold}
        hint="The only ones that say anything about Expo. Force-stop between taps."
      />
      <Medians
        label="Warm runs (control)"
        records={warm}
        hint="Application.onCreate does not run here. This is Android's floor, not a verdict."
      />

      {records.map((record) => (
        <Sample key={record.client_event_id} record={record} />
      ))}

      {unreadable.length > 0 ? (
        <Text style={styles.warning}>Unreadable files: {unreadable.join(', ')}</Text>
      ) : null}

      <Text style={styles.footnote}>
        The perceived total starts at the NFC dispatch line in logcat, which no code inside the app
        can see. Budget: {PERCEIVED_BUDGET_MS} ms perceived, cold.
      </Text>

      <Tappable
        style={styles.button}
        onPress={() => {
          clearSamples();
          void load();
        }}
      >
        <Text style={styles.buttonText}>Clear samples</Text>
      </Tappable>

      {loading ? <ActivityIndicator color={colour.accent} /> : null}
    </ScrollView>
  );
}

function Medians({
  label,
  records,
  hint,
}: {
  label: string;
  records: MetricRecord[];
  hint: string;
}) {
  if (records.length === 0) return null;

  const summaries = records.map(summarise);
  const applicationOnCreate = medianOf(summaries.map((summary) => summary.applicationOnCreateMs));
  const coldAppWork = medianOf(summaries.map((summary) => summary.coldAppWorkMs));
  const tapWork = medianOf(summaries.map((summary) => summary.tapWorkMs));

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>
        {label} · median of {records.length}
      </Text>
      <Text style={styles.hint}>{hint}</Text>
      <Row label="Application.onCreate" ms={applicationOnCreate} emphasis />
      <Row label="process start → toast" ms={coldAppWork} emphasis />
      <Row label="activity start → toast" ms={tapWork} />
    </View>
  );
}

function Sample({ record }: { record: MetricRecord }) {
  const summary: Summary = summarise(record);

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>
        {summary.cold ? 'COLD' : 'WARM'} · {record.debuggable ? 'dev client' : 'release'} ·{' '}
        {record.isolated_process ? 'isolated process' : 'shared process'}
      </Text>
      <Text style={styles.hint}>
        {record.device} · API {record.android_sdk} · {record.process_name}
      </Text>
      <Text style={styles.hint}>
        process age at tap:{' '}
        {summary.processAgeAtTapMs === null ? 'unknown' : `${summary.processAgeAtTapMs} ms`}
      </Text>

      {summary.intervals.map((interval) => (
        <Row key={interval.label} label={interval.label} ms={interval.ms} note={interval.note} />
      ))}

      {summary.coldAppWorkMs !== null ? (
        <Row label="process start → toast" ms={summary.coldAppWorkMs} emphasis />
      ) : (
        <Row label="activity start → toast" ms={summary.tapWorkMs} emphasis />
      )}

      {record.failure ? <Text style={styles.warning}>{record.failure}</Text> : null}
    </View>
  );
}

function Row({
  label,
  ms,
  note,
  emphasis,
}: {
  label: string;
  ms: number | null;
  note?: string | undefined;
  emphasis?: boolean;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.rowHead}>
        <Text style={[styles.rowLabel, emphasis ? styles.rowLabelEmphasis : null]}>{label}</Text>
        <Text style={[styles.rowValue, emphasis ? styles.rowValueEmphasis : null]}>
          {ms === null ? '—' : `${ms} ms`}
        </Text>
      </View>
      {note ? <Text style={styles.note}>{note}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl },
  back: { alignSelf: 'flex-start', paddingVertical: space.xs },
  backText: { color: colour.muted, fontSize: 14 },
  title: { color: colour.text, fontSize: 22, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13, marginTop: -space.sm },
  empty: { color: colour.muted, fontSize: 14, lineHeight: 20 },
  card: {
    backgroundColor: colour.card,
    borderRadius: 12,
    padding: 14,
    gap: 6,
    borderWidth: 1,
    borderColor: colour.line,
  },
  cardTitle: { color: colour.text, fontSize: 14, fontWeight: '600' },
  hint: { color: colour.dim, fontSize: 11 },
  row: { gap: 2 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  rowLabel: { color: '#c9ced4', fontSize: 13, flexShrink: 1, paddingRight: 8 },
  rowLabelEmphasis: { color: colour.text, fontWeight: '600' },
  rowValue: { color: '#c9ced4', fontSize: 13, ...tabular },
  rowValueEmphasis: { color: colour.accent, fontWeight: '600' },
  note: { color: '#6b7178', fontSize: 10, lineHeight: 14 },
  warning: { color: colour.missed, fontSize: 12 },
  footnote: { color: colour.dim, fontSize: 11, lineHeight: 16 },
  button: {
    marginTop: space.sm,
    backgroundColor: '#23262c',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonText: { color: '#c9ced4', fontSize: 13, fontWeight: '600' },
});

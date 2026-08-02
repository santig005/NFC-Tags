/**
 * Two things, and they are deliberately not merged.
 *
 * The top of the screen is the real app in its first useful form: it takes the
 * taps the native layer captured, queues them, and sends them. The rest is the
 * stopwatch, which stays until the tap has been measured on hardware and the
 * startup branch is settled.
 *
 * Keeping them apart matters — the measurement has to be readable on a build
 * that is otherwise doing its normal work, and deleting the harness later should
 * not disturb anything above it.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
// Imported to prove the shared transport resolves through Metro from a pnpm
// workspace: the package is pure ESM and consumed from its build output.
import { backoffDelay } from '@nfc-tags/client';
import { byMostRecent, medianOf, summarise } from './marks';
import type { MetricRecord, Summary } from './marks';
import { clearSamples, pendingSpoolCount, readSamples } from './spool';
import { SyncPanel } from './SyncPanel';

/** Agreed before measuring, so the number arrives as a verdict and not a debate. */
const PERCEIVED_BUDGET_MS = 300;

export function App() {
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
    <View style={styles.screen}>
      <StatusBar style="light" />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
      >
        <Text style={styles.title}>NFC Tags</Text>
        <SyncPanel onChanged={() => void load()} />

        <Text style={styles.sectionTitle}>Tap stopwatch</Text>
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
        <Text style={styles.footnote}>
          Shared transport reachable: a first retry backs off {backoffDelay(1)} ms.
        </Text>

        <Pressable
          style={styles.button}
          onPress={() => {
            clearSamples();
            void load();
          }}
        >
          <Text style={styles.buttonText}>Clear samples</Text>
        </Pressable>

        {loading ? <ActivityIndicator color="#8ab4f8" /> : null}
      </ScrollView>
    </View>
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
  screen: { flex: 1, backgroundColor: '#101114' },
  content: { padding: 20, paddingTop: 56, gap: 12 },
  title: { color: '#f5f6f7', fontSize: 24, fontWeight: '600' },
  sectionTitle: { color: '#f5f6f7', fontSize: 17, fontWeight: '600', marginTop: 12 },
  subtitle: { color: '#9aa0a6', fontSize: 13 },
  empty: { color: '#9aa0a6', fontSize: 14, lineHeight: 20, marginTop: 8 },
  card: {
    backgroundColor: '#181a1f',
    borderRadius: 12,
    padding: 14,
    gap: 6,
    borderWidth: 1,
    borderColor: '#23262c',
  },
  cardTitle: { color: '#f5f6f7', fontSize: 14, fontWeight: '600' },
  hint: { color: '#7e858c', fontSize: 11 },
  row: { gap: 2 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  rowLabel: { color: '#c9ced4', fontSize: 13, flexShrink: 1, paddingRight: 8 },
  rowLabelEmphasis: { color: '#f5f6f7', fontWeight: '600' },
  rowValue: { color: '#c9ced4', fontSize: 13, fontVariant: ['tabular-nums'] },
  rowValueEmphasis: { color: '#8ab4f8', fontWeight: '600' },
  note: { color: '#6b7178', fontSize: 10, lineHeight: 14 },
  warning: { color: '#f28b82', fontSize: 12 },
  footnote: { color: '#7e858c', fontSize: 11, lineHeight: 16 },
  button: {
    marginTop: 8,
    backgroundColor: '#23262c',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonText: { color: '#c9ced4', fontSize: 13, fontWeight: '600' },
});

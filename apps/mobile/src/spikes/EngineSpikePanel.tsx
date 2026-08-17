/**
 * The on-device face of the engine spike.
 *
 * It lives in Diagnostics for the same reason the stopwatch does: it is an
 * instrument, not a feature, and the question it answers comes back every time
 * the runtime changes underneath it.
 *
 * Rendering it is what makes the spike real. A module that nothing reaches is a
 * module Metro is free to never resolve, and "it bundled" would then prove
 * nothing at all.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Tappable } from '../components/Tappable';
import { colour, space, tabular } from '../theme';
import type { Check } from './engineOnDevice';
import { runEngineSpike } from './engineOnDevice';

export function EngineSpikePanel() {
  const [report, setReport] = useState(() => runEngineSpike());
  const [expanded, setExpanded] = useState(false);

  const verdict = report.failed === 0 ? 'PASS' : 'FAIL';
  const shown = expanded ? report.checks : report.checks.filter((check) => !check.passed);

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>
        Engine on device · {verdict} {report.passed}/{report.checks.length}
      </Text>
      <Text style={styles.hint}>{report.runtime}</Text>
      <Text style={styles.hint}>
        One full pass — windows, cascade, progress, sentence — in {report.engineMs} ms.
      </Text>

      {report.failed === 0 && !expanded ? (
        <Text style={styles.pass}>
          packages/core resolves, and Hermes&apos;s Intl matches Node&apos;s ICU on every value the
          engine depends on.
        </Text>
      ) : null}

      {shown.map((check) => (
        <CheckRow key={check.name} check={check} />
      ))}

      <Tappable
        style={styles.button}
        onPress={() => {
          setExpanded((previous) => !previous);
          setReport(runEngineSpike());
        }}
      >
        <Text style={styles.buttonText}>{expanded ? 'Show failures only' : 'Show all checks'}</Text>
      </Tappable>
    </View>
  );
}

function CheckRow({ check }: { check: Check }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowHead}>
        <Text style={[styles.rowLabel, check.passed ? null : styles.rowLabelFailed]}>
          {check.passed ? '✓' : '✗'} {check.name}
        </Text>
      </View>
      <Text style={styles.note}>{check.why}</Text>
      {check.passed ? null : (
        <>
          <Text style={styles.expected}>expected {check.expected}</Text>
          <Text style={styles.actual}>got {check.actual}</Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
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
  pass: { color: colour.accent, fontSize: 12, lineHeight: 17, marginTop: space.xs },
  row: { gap: 2, marginTop: space.xs },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  rowLabel: { color: '#c9ced4', fontSize: 13, flexShrink: 1, paddingRight: 8 },
  rowLabelFailed: { color: colour.missed, fontWeight: '600' },
  note: { color: '#6b7178', fontSize: 10, lineHeight: 14 },
  expected: { color: colour.dim, fontSize: 10, ...tabular },
  actual: { color: colour.missed, fontSize: 10, ...tabular },
  button: {
    marginTop: space.sm,
    backgroundColor: '#23262c',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonText: { color: '#c9ced4', fontSize: 13, fontWeight: '600' },
});

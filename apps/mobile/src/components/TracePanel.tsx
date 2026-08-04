/**
 * Where the time went, on the screen next to the tap stopwatch.
 *
 * Two readings, because they answer different questions. The totals say *what*
 * is slow across everything that has happened; the sequence says *why* one
 * screen felt slow, because it shows the calls in order and whether they ran
 * one after another or inside each other.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { clearSpans, recentSpans, slowestByTotal } from '../trace';
import { colour, space, tabular } from '../theme';

/** Anything slower than this is worth looking at rather than scrolling past. */
const NOTABLE_MS = 400;

export function TracePanel() {
  const [, setTick] = useState(0);
  const refresh = () => setTick((count) => count + 1);

  const totals = slowestByTotal();
  const recent = recentSpans().slice(0, 25);

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Where the time goes</Text>
      <Text style={styles.hint}>
        Every request, engine pass and database open since the app started. Open a slow screen,
        then come back here.
      </Text>

      {totals.length === 0 ? (
        <Text style={styles.hint}>Nothing recorded yet.</Text>
      ) : (
        <>
          <Text style={styles.section}>Slowest by total</Text>
          {totals.slice(0, 8).map((row) => (
            <View key={row.name} style={styles.row}>
              <Text style={[styles.name, row.total >= NOTABLE_MS ? styles.hot : null]}>
                {row.name}
              </Text>
              <Text style={styles.value}>
                {Math.round(row.total)} ms
                {row.count > 1 ? ` · ${row.count}× · worst ${Math.round(row.worst)}` : ''}
              </Text>
            </View>
          ))}

          <Text style={styles.section}>Most recent, in order</Text>
          {recent.map((span, index) => (
            <View key={`${span.at}-${index}`} style={styles.row}>
              <Text
                style={[styles.name, span.failed ? styles.failed : null]}
                numberOfLines={1}
              >
                {'· '.repeat(span.depth)}
                {span.name}
                {span.failed ? ` — ${span.failed}` : ''}
              </Text>
              <Text style={[styles.value, span.ms >= NOTABLE_MS ? styles.hot : null]}>
                {Math.round(span.ms)} ms
              </Text>
            </View>
          ))}
        </>
      )}

      <View style={styles.actions}>
        <Pressable style={styles.button} onPress={refresh}>
          <Text style={styles.buttonText}>Refresh</Text>
        </Pressable>
        <Pressable
          style={styles.button}
          onPress={() => {
            clearSpans();
            refresh();
          }}
        >
          <Text style={styles.buttonText}>Clear</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colour.card,
    borderRadius: 12,
    padding: 14,
    gap: 4,
    borderWidth: 1,
    borderColor: colour.line,
  },
  cardTitle: { color: colour.text, fontSize: 14, fontWeight: '600' },
  hint: { color: colour.dim, fontSize: 11, lineHeight: 15 },
  section: { color: colour.muted, fontSize: 11, marginTop: space.sm, fontWeight: '600' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 },
  name: { color: '#c9ced4', fontSize: 11, flexShrink: 1 },
  value: { color: '#c9ced4', fontSize: 11, ...tabular },
  hot: { color: colour.behind, fontWeight: '600' },
  failed: { color: colour.missed },
  actions: { flexDirection: 'row', gap: space.sm, marginTop: space.sm },
  button: {
    flex: 1,
    backgroundColor: '#23262c',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  buttonText: { color: '#c9ced4', fontSize: 12, fontWeight: '600' },
});

/**
 * Where the app is pointed, and where the instruments live now.
 *
 * The sync panel was the top of the front page because for a while it was the
 * only thing the app did. It is plumbing: how many taps are waiting and why the
 * queue is not moving matter enormously on the day something is broken and not
 * at all on the other days.
 */

import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Tappable } from '../components/Tappable';
import { SyncPanel } from '../SyncPanel';
import { colour, space } from '../theme';

export function SettingsScreen({
  onOpenDiagnostics,
  onOpenHabits,
  onChanged,
}: {
  onOpenDiagnostics: () => void;
  onOpenHabits: () => void;
  onChanged?: () => void;
}) {
  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>Settings</Text>

      <SyncPanel onChanged={onChanged} />

      <Text style={styles.sectionTitle}>Habits</Text>
      <Tappable style={styles.rowCard} onPress={onOpenHabits}>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Habits and goals</Text>
          <View style={styles.spacer} />
          <Text style={styles.chevron}>›</Text>
        </View>
        <Text style={styles.rowHint}>
          Add one, change what it asks for, or archive it. Changes are saved here first and reach
          the server on the next sync.
        </Text>
      </Tappable>

      <Text style={styles.sectionTitle}>Diagnostics</Text>
      <Tappable style={styles.rowCard} onPress={onOpenDiagnostics}>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Tap stopwatch</Text>
          <View style={styles.spacer} />
          <Text style={styles.chevron}>›</Text>
        </View>
        <Text style={styles.rowHint}>
          Startup and tap timings from real taps. Kept for the next time the startup path changes.
        </Text>
      </Tappable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl },
  title: { color: colour.text, fontSize: 24, fontWeight: '600' },
  sectionTitle: {
    color: colour.dim,
    fontSize: 10.5,
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginTop: space.sm,
  },
  rowCard: {
    backgroundColor: colour.card,
    borderRadius: 13,
    padding: 13,
    gap: 5,
    borderWidth: 1,
    borderColor: colour.line,
  },
  row: { flexDirection: 'row', alignItems: 'center' },
  rowLabel: { color: colour.text, fontSize: 14 },
  rowHint: { color: colour.dim, fontSize: 11.5, lineHeight: 16 },
  spacer: { flex: 1 },
  chevron: { color: colour.dim, fontSize: 16 },
});

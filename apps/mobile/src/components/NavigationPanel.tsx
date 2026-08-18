/**
 * The last hundred moves, and who asked for each.
 *
 * Sits beside the trace panel because it answers the neighbouring question. The
 * trace says where the time went; this says why the screen changed — and the
 * useful reading is almost always the rows that are *not* `press`.
 *
 * It earned its place the day a write kept failing on hardware with the person
 * thrown back to the sticker list. The cause was a background sync remounting
 * the screen, which cancelled the open radio session underneath the write. From
 * the outside that is indistinguishable from having pressed something, and no
 * amount of staring at the failure message would have said otherwise.
 */

import { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Cause, Move } from '../navigation';
import { clearMoves, recentMoves } from '../navigation';
import { colour, space, tabular } from '../theme';
import { Tappable } from './Tappable';

export function NavigationPanel() {
  const [moves, setMoves] = useState<Move[]>([]);
  const [open, setOpen] = useState(false);

  const show = useCallback(() => {
    setMoves(recentMoves());
    setOpen(true);
  }, []);

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.title}>Screen moves</Text>
        <View style={styles.spacer} />
        <Tappable style={styles.pill} accessibilityRole="button" onPress={show}>
          <Text style={styles.pillText}>{open ? 'Refresh' : 'Show'}</Text>
        </Tappable>
        {open ? (
          <Tappable
            style={styles.pill}
            accessibilityRole="button"
            onPress={() => {
              clearMoves();
              setMoves([]);
            }}
          >
            <Text style={styles.pillText}>Clear</Text>
          </Tappable>
        ) : null}
      </View>

      {!open ? (
        <Text style={styles.hint}>
          Where the screen went and what moved it. Anything that is not “press” moved without being
          asked.
        </Text>
      ) : moves.length === 0 ? (
        <Text style={styles.hint}>Nothing recorded yet.</Text>
      ) : (
        moves.map((move) => (
          <View key={`${move.at}-${move.to}`} style={styles.move}>
            <Text style={[styles.cause, causeStyle(move.cause)]}>{move.cause}</Text>
            <View style={styles.body}>
              <Text style={styles.to}>{move.to}</Text>
              {move.note ? <Text style={styles.note}>{move.note}</Text> : null}
            </View>
            <Text style={styles.clock}>{clockOf(move.at)}</Text>
          </View>
        ))
      )}
    </View>
  );
}

/**
 * `press` is the quiet one on purpose. It is the only cause that is never a
 * bug, so it should be the one the eye skips over.
 */
function causeStyle(cause: Cause) {
  if (cause === 'press') return { color: colour.muted };
  if (cause === 'back') return { color: colour.muted };
  if (cause === 'flow') return { color: colour.accent };
  return { color: colour.behind };
}

function clockOf(instant: number): string {
  const date = new Date(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colour.card,
    borderRadius: 12,
    padding: 13,
    gap: 8,
    borderWidth: 1,
    borderColor: colour.line,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  spacer: { flex: 1 },
  title: { color: colour.text, fontSize: 14, fontWeight: '600' },
  hint: { color: colour.muted, fontSize: 11.5, lineHeight: 17 },
  pill: {
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  pillText: { color: colour.accent, fontSize: 12, fontWeight: '600' },

  move: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm },
  cause: { fontSize: 11, fontWeight: '700', width: 62 },
  body: { flex: 1 },
  to: { color: colour.text, fontSize: 12, fontFamily: 'monospace' },
  note: { color: colour.muted, fontSize: 11, lineHeight: 15 },
  clock: { color: colour.muted, fontSize: 11, ...tabular },
});

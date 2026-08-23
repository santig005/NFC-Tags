/**
 * A set of times, as chips you add to and take from.
 *
 * The list this replaces was one comma-separated text field, which is the worst
 * version of the problem `TimeField` solves: the same unpadded values, plus a
 * separator somebody has to get right, plus no way to remove one entry without
 * editing around it.
 *
 * Sorted and de-duplicated by `parseTimeList` on the way out, because two
 * reminder times are a set rather than a sequence — and because `planReminders`
 * sliced an unsorted list against its cap, so the order somebody typed used to
 * decide which nudge survived.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { formatLocalTime, parseLocalTime, parseTimeList } from '../localTime';
import { colour, space, tabular } from '../theme';
import { Tappable } from './Tappable';
import { TimeSheet } from './TimeField';

export function TimeListField({
  label,
  times,
  onChange,
  empty,
}: {
  label: string;
  times: readonly string[];
  onChange: (times: string[]) => void;
  /** What to say when there are none, which is a state with meaning. */
  empty: string;
}) {
  const [adding, setAdding] = useState(false);

  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>

      <View style={styles.chips}>
        {times.map((time) => (
          <Tappable
            key={time}
            style={styles.chip}
            onPress={() => onChange(times.filter((entry) => entry !== time))}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${time}`}
          >
            <Text style={styles.chipText}>{time}</Text>
            <Text style={styles.chipRemove}>×</Text>
          </Tappable>
        ))}

        <Tappable style={styles.add} onPress={() => setAdding(true)} accessibilityRole="button">
          <Text style={styles.addText}>+ Add a time</Text>
        </Tappable>
      </View>

      {times.length === 0 ? <Text style={styles.note}>{empty}</Text> : null}

      <TimeSheet
        title={label}
        open={adding}
        minutes={suggest(times)}
        onCancel={() => setAdding(false)}
        onPick={(picked) => {
          setAdding(false);
          onChange(parseTimeList([...times, formatLocalTime(picked)].join(',')));
        }}
      />
    </View>
  );
}

/**
 * Where the wheel opens when adding another one.
 *
 * An hour after the last time rather than a fixed default: a second reminder is
 * almost always later than the first, and starting at 08:00 every time would
 * make the common case the longest scroll.
 */
function suggest(times: readonly string[]): number {
  const last = times[times.length - 1];
  const minutes = last === undefined ? null : parseLocalTime(last);
  return minutes === null ? 8 * 60 : Math.min(23 * 60 + 59, minutes + 60);
}

const styles = StyleSheet.create({
  field: { gap: space.xs },
  label: { color: colour.muted, fontSize: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, alignItems: 'center' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderWidth: 1,
    borderColor: colour.line,
    borderRadius: 999,
    paddingLeft: space.md,
    paddingRight: space.sm,
    paddingVertical: space.sm,
    backgroundColor: colour.ground,
  },
  chipText: { color: colour.text, fontSize: 15, ...tabular },
  chipRemove: { color: colour.dim, fontSize: 16, paddingHorizontal: space.xs },
  add: {
    borderRadius: 999,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderWidth: 1,
    borderColor: colour.line,
    borderStyle: 'dashed',
  },
  addText: { color: colour.accent, fontSize: 14, fontWeight: '600' },
  note: { color: colour.dim, fontSize: 11, lineHeight: 16 },
});

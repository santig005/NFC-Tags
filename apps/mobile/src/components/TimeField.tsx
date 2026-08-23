/**
 * Picking a time by turning it, rather than by typing it.
 *
 * Every time in this app was a text input, which is three problems in one. It
 * opens a keyboard to enter four digits and a colon; it accepts `8:00`, which is
 * valid and renders inconsistently everywhere afterwards; and it accepts `2500`,
 * which is not a time at all and fails at save with a schema message.
 *
 * Deliberately built out of `Modal` and `ScrollView` rather than
 * `@react-native-community/datetimepicker`. That package is a native module, and
 * every native module here costs a prebuild, a Gradle run and another startup
 * `ContentProvider` on the path Settings -> Diagnostics measures — for a wheel
 * of numbers. The platform picker would be more familiar; it is not worth 30 ms
 * of the tap budget.
 *
 * The sheet is this app's first modal, and §1.12 and §1.14 of the interface
 * audit have both been waiting for one.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent, StyleProp, ViewStyle } from 'react-native';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatLocalTime, parseLocalTime } from '../localTime';
import { colour, space, tabular } from '../theme';
import { Tappable } from './Tappable';

const ROW = 44;
/** Odd, so one row is centred and the rest frame it. */
const VISIBLE = 5;

export function TimeField({
  label,
  value,
  onChange,
  style,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  style?: StyleProp<ViewStyle>;
}) {
  const [open, setOpen] = useState(false);
  const minutes = parseLocalTime(value);

  return (
    <View style={[styles.field, style]}>
      <Text style={styles.label}>{label}</Text>
      <Tappable
        style={styles.box}
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${value.trim() || 'not set'}`}
      >
        <Text style={[styles.value, minutes === null ? styles.valueOff : null]}>
          {minutes === null ? value.trim() || 'Set a time' : formatLocalTime(minutes)}
        </Text>
      </Tappable>

      <TimeSheet
        title={label}
        open={open}
        // A value this cannot read opens the wheel somewhere sensible rather
        // than refusing to open — repairing such a value is what it is for.
        minutes={minutes ?? 8 * 60}
        onCancel={() => setOpen(false)}
        onPick={(picked) => {
          setOpen(false);
          onChange(formatLocalTime(picked));
        }}
      />
    </View>
  );
}

/** The wheel itself, so a list of times can reuse it without a labelled box. */
export function TimeSheet({
  title,
  open,
  minutes,
  onPick,
  onCancel,
}: {
  title: string;
  open: boolean;
  minutes: number;
  onPick: (minutes: number) => void;
  onCancel: () => void;
}) {
  const [hour, setHour] = useState(Math.floor(minutes / 60));
  const [minute, setMinute] = useState(minutes % 60);

  // Reopening on a different field must not show the last field's time.
  useEffect(() => {
    if (!open) return;
    setHour(Math.floor(minutes / 60));
    setMinute(minutes % 60);
  }, [open, minutes]);

  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      // Hardware back closes the sheet rather than the screen behind it, which
      // is §1.13's rule one level down.
      onRequestClose={onCancel}
    >
      <View style={styles.scrim}>
        <View style={styles.sheet}>
          <Text style={styles.sheetTitle}>{title}</Text>

          <View style={styles.wheels}>
            <View style={styles.band} pointerEvents="none" />
            <Column values={HOURS} value={hour} onChange={setHour} />
            <Text style={styles.colon}>:</Text>
            <Column values={MINUTES} value={minute} onChange={setMinute} />
          </View>

          <View style={styles.actions}>
            <Tappable style={styles.action} onPress={onCancel} accessibilityRole="button">
              <Text style={styles.actionText}>Cancel</Text>
            </Tappable>
            <Tappable
              style={[styles.action, styles.actionPrimary]}
              onPress={() => onPick(hour * 60 + minute)}
              accessibilityRole="button"
            >
              <Text style={[styles.actionText, styles.actionTextPrimary]}>
                {formatLocalTime(hour * 60 + minute)}
              </Text>
            </Tappable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const HOURS = Array.from({ length: 24 }, (_, index) => index);
const MINUTES = Array.from({ length: 60 }, (_, index) => index);

function Column({
  values,
  value,
  onChange,
}: {
  values: readonly number[];
  value: number;
  onChange: (value: number) => void;
}) {
  const ref = useRef<ScrollView>(null);

  // Not `contentOffset`, which React Native honours on iOS only. Laying out
  // first and then scrolling without animation is what puts the current value
  // under the band on Android.
  const settle = useCallback(() => {
    ref.current?.scrollTo({ y: values.indexOf(value) * ROW, animated: false });
  }, [value, values]);

  const landed = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const index = Math.round(event.nativeEvent.contentOffset.y / ROW);
    const picked = values[Math.max(0, Math.min(values.length - 1, index))];
    if (picked !== undefined && picked !== value) onChange(picked);
  };

  return (
    <ScrollView
      ref={ref}
      style={styles.column}
      contentContainerStyle={styles.columnContent}
      showsVerticalScrollIndicator={false}
      snapToInterval={ROW}
      decelerationRate="fast"
      onLayout={settle}
      // Both, because a slow drag produces no momentum and would otherwise
      // leave the wheel showing one number while reporting another.
      onMomentumScrollEnd={landed}
      onScrollEndDrag={landed}
    >
      {values.map((entry) => (
        <View key={entry} style={styles.row}>
          <Text style={[styles.rowText, entry === value ? styles.rowTextOn : null]}>
            {String(entry).padStart(2, '0')}
          </Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  field: { gap: space.xs, flex: 1 },
  label: { color: colour.muted, fontSize: 12 },
  box: {
    borderWidth: 1,
    borderColor: colour.line,
    borderRadius: 10,
    paddingHorizontal: space.md,
    paddingVertical: space.md,
    backgroundColor: colour.ground,
  },
  value: { color: colour.text, fontSize: 16, ...tabular },
  valueOff: { color: colour.dim },

  scrim: {
    flex: 1,
    backgroundColor: '#000000b0',
    justifyContent: 'center',
    padding: space.xl,
  },
  sheet: {
    backgroundColor: colour.card,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colour.line,
    padding: space.lg,
    gap: space.md,
  },
  sheetTitle: { color: colour.text, fontSize: 16, fontWeight: '600' },

  wheels: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: space.sm },
  band: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: ROW * 2,
    height: ROW,
    borderRadius: 8,
    backgroundColor: colour.track,
  },
  colon: { color: colour.muted, fontSize: 20, ...tabular },
  column: { height: ROW * VISIBLE, width: 72 },
  columnContent: { paddingVertical: ROW * 2 },
  row: { height: ROW, alignItems: 'center', justifyContent: 'center' },
  rowText: { color: colour.dim, fontSize: 20, ...tabular },
  rowTextOn: { color: colour.text, fontWeight: '600' },

  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.sm },
  action: { paddingHorizontal: space.lg, paddingVertical: space.md, borderRadius: 10 },
  actionPrimary: { backgroundColor: colour.accent, minWidth: 96, alignItems: 'center' },
  actionText: { color: colour.accent, fontSize: 15, fontWeight: '600' },
  actionTextPrimary: { color: colour.accentInk, ...tabular },
});

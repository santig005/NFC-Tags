/**
 * What just happened, drawn where the thumb already is.
 *
 * Anchored above the tab bar rather than at the top of a scroll view (§1.5), and
 * it clears itself (§1.6). Tapping it dismisses it early, because the one thing
 * worse than a message nobody sees is one that will not go away.
 *
 * No `Animated`: the app has none, and adding a fade here would be the first of
 * a class of decision the audit's §4 wants made deliberately and in order.
 */

import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Notice } from '../notice';
import { onNotice } from '../notice';
import { colour, space } from '../theme';

/** Long enough to read a sentence, short enough not to become furniture. */
const OK_MS = 2600;
/** An error gets longer, because it usually names something to go and do. */
const PROBLEM_MS = 6000;

export function Snackbar() {
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    onNotice(setNotice);
    return () => onNotice(null);
  }, []);

  useEffect(() => {
    if (notice === null) return;

    const timer = setTimeout(
      () => setNotice((current) => (current?.id === notice.id ? null : current)),
      notice.tone === 'ok' ? OK_MS : PROBLEM_MS,
    );
    return () => clearTimeout(timer);
    // Keyed on the id rather than on the notice, so the same sentence twice
    // restarts the clock instead of inheriting the first one's remaining time.
  }, [notice]);

  if (notice === null) return null;

  return (
    <View style={styles.frame} pointerEvents="box-none">
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.bar, toneStyle(notice.tone)]}
        onPress={() => setNotice(null)}
      >
        {notice.text}
      </Text>
    </View>
  );
}

function toneStyle(tone: Notice['tone']) {
  if (tone === 'error') return styles.error;
  if (tone === 'warn') return styles.warn;
  return styles.ok;
}

const styles = StyleSheet.create({
  frame: {
    position: 'absolute',
    left: space.md,
    right: space.md,
    bottom: space.sm,
  },
  bar: {
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 13,
    lineHeight: 18,
    overflow: 'hidden',
  },
  ok: { backgroundColor: '#16241a', borderColor: '#2c4a33', color: colour.done },
  warn: { backgroundColor: '#2a2410', borderColor: '#4a4127', color: colour.behind },
  error: { backgroundColor: '#2a1717', borderColor: '#4a2b2b', color: colour.missed },
});

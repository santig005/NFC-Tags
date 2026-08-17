/**
 * A `Pressable` that moves when it is touched, and is big enough to hit.
 *
 * Two findings, one component. §1.1: about thirty pressables in this app and not
 * one of them acknowledged a touch — on a path that could block for ten seconds,
 * which meant there was no way to tell a registered tap from an ignored one, so
 * people tapped again. §3.4: one of thirteen targets met Android's 48dp
 * guideline; the log pill measured about 31.
 *
 * `hitSlop` defaults to 8 rather than being opt-in, because the finding is that
 * every place which needed it had forgotten it. A caller that genuinely wants a
 * bare target passes `hitSlop={0}` and has to mean it.
 *
 * The ripple and the opacity are both here on purpose: the ripple is Android's
 * own idiom and reads as native, and the opacity is what shows on a surface the
 * ripple is invisible against.
 */

import type { PressableProps, StyleProp, ViewStyle } from 'react-native';
import { Pressable, StyleSheet } from 'react-native';

export interface TappableProps extends Omit<PressableProps, 'style'> {
  style?: StyleProp<ViewStyle>;
}

export function Tappable({ style, hitSlop = 8, children, ...rest }: TappableProps) {
  return (
    <Pressable
      {...rest}
      hitSlop={hitSlop}
      android_ripple={{ color: '#ffffff18' }}
      style={({ pressed }) => [style, pressed ? styles.pressed : null]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.6 },
});

/**
 * The origin the stickers carry, editable where the URLs are read.
 *
 * Separate from the server address on purpose: the app never fetches what is on
 * a chip, it only reads the id out of it. Putting the two side by side in
 * Settings would suggest they have to agree, and the whole point is that they do
 * not — the server can move without a sticker being rewritten, and the day this
 * becomes a real domain is the day iOS becomes possible at all.
 */

import { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { colour, space } from '../theme';
import { Tappable } from './Tappable';

export function TagOriginField({
  value,
  onSave,
}: {
  value: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);

  // Follows the stored value until the moment it is being edited, so a refresh
  // arriving mid-typing cannot overwrite what is on the keyboard.
  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  return (
    <View style={styles.card}>
      <Text style={styles.label}>Tag URL origin</Text>
      <TextInput
        style={styles.input}
        value={draft}
        onChangeText={setDraft}
        onFocus={() => setEditing(true)}
        placeholder="https://tags.example.com"
        placeholderTextColor={colour.dim}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />
      <Text style={styles.hint}>
        What is written on the chips. Not where this app sends taps — that is the server address in
        Settings, and they are allowed to differ.
      </Text>

      {draft !== value ? (
        <Tappable
          style={styles.save}
          onPress={() => {
            setEditing(false);
            onSave(draft);
          }}
        >
          <Text style={styles.saveText}>Save origin</Text>
        </Tappable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colour.card,
    borderRadius: 13,
    padding: 13,
    gap: 7,
    borderWidth: 1,
    borderColor: colour.line,
  },
  label: { color: colour.dim, fontSize: 11 },
  input: {
    backgroundColor: colour.ground,
    borderWidth: 1,
    borderColor: '#1f232a',
    borderRadius: 8,
    color: colour.text,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 12,
    fontFamily: 'monospace',
  },
  hint: { color: colour.dim, fontSize: 11, lineHeight: 16 },
  save: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
    marginTop: space.xs,
  },
  saveText: { color: colour.accent, fontSize: 12.5, fontWeight: '600' },
});

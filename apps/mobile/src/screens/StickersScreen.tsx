/**
 * Every sticker, its id, and the URL to write on it.
 *
 * This screen exists because writing a sticker used to mean opening a code
 * editor on a laptop, copying a URL out of a private file, sending it to the
 * phone through a notes app, and pasting it into NFC Tools. Five of eight
 * stickers went unwritten purely because of that, which makes friction a
 * feature-shaped hole rather than a papercut.
 *
 * "Written" is not a checkbox. A checkbox is trusted the moment it is ticked and
 * starts lying immediately; what the system genuinely knows is whether the tag
 * has ever recorded anything, which is stricter and more useful — a sticker that
 * has never been tapped is unwritten, mis-written or unstuck, and all three want
 * the same thing from you. Tapping one after writing it turns confirmation into
 * verification.
 */

import type { TagView, TodayResponse } from '@nfc-tags/schemas';
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { TagOriginField } from '../components/TagOriginField';
import { loadTags, loadToday } from '../dashboard';
import { readTagOrigin, writeTagOrigin } from '../settings';
import { database } from '../sync';
import { colour, space, tabular } from '../theme';

export function StickersScreen() {
  const [tags, setTags] = useState<TagView[]>([]);
  const [today, setToday] = useState<TodayResponse | null>(null);
  const [origin, setOrigin] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [tagList, day] = await Promise.all([loadTags(), loadToday()]);
      setTags(tagList.value?.tags ?? []);
      setToday(day.value);
      setNotice(tagList.error ?? null);
      setOrigin(await readTagOrigin(await database()));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveOrigin = useCallback(async (value: string) => {
    await writeTagOrigin(await database(), value);
    setOrigin(value);
  }, []);

  const copy = useCallback(async (tagId: string, url: string) => {
    await Clipboard.setStringAsync(url);
    setCopied(tagId);
  }, []);

  const active = tags.filter((tag) => tag.active);
  const proven = active.filter((tag) => tag.last_event_at !== null).length;

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Text style={styles.title}>Stickers</Text>
      <Text style={styles.subtitle}>
        {active.length === 0
          ? 'No stickers yet'
          : `${proven} of ${active.length} have ever been tapped`}
      </Text>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      {active.map((tag) => (
        <Sticker
          key={tag.tag_id}
          tag={tag}
          name={nameOf(today, tag)}
          url={urlFor(origin, tag.tag_id)}
          copied={copied === tag.tag_id}
          onCopy={() => void copy(tag.tag_id, urlFor(origin, tag.tag_id))}
        />
      ))}

      <TagOriginField value={origin} onSave={(value) => void saveOrigin(value)} />
      <HowToWrite />
    </ScrollView>
  );
}

function Sticker({
  tag,
  name,
  url,
  copied,
  onCopy,
}: {
  tag: TagView;
  name: string;
  url: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <View style={styles.card}>
      <View style={styles.cardTop}>
        <Text style={styles.name}>{name}</Text>
        <View style={[styles.dot, tag.last_event_at === null ? styles.dotCold : null]} />
        <Text style={styles.state}>
          {tag.last_event_at === null ? 'never tapped' : sinceLabel(Date.parse(tag.last_event_at))}
        </Text>
      </View>

      <Text style={styles.tagId}>{tag.tag_id}</Text>
      <Text style={styles.url} numberOfLines={1}>
        {url}
      </Text>

      <View style={styles.row}>
        <View style={styles.spacer} />
        <Pressable style={styles.pill} onPress={onCopy}>
          <Text style={styles.pillText}>{copied ? 'Copied' : 'Copy URL'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * The two records, in the order that decides whether a tap reaches this app.
 *
 * Copying a URL writes one record. The AAR has to come *after* it: Android reads
 * the records in order, and an AAR placed first launches the app's own icon
 * instead of the activity that captures the tap. It is exactly the step that is
 * easy to get wrong and fails silently, so it is written down where the copying
 * happens rather than in a document on a laptop.
 */
function HowToWrite() {
  const [open, setOpen] = useState(false);

  return (
    <View style={[styles.card, styles.help]}>
      <Pressable style={styles.row} onPress={() => setOpen(!open)}>
        <Text style={styles.helpTitle}>How to write one</Text>
        <View style={styles.spacer} />
        <Text style={styles.chevron}>{open ? '⌄' : '›'}</Text>
      </Pressable>

      {open ? (
        <View style={styles.helpBody}>
          <Text style={styles.helpLine}>1 · Copy the URL above.</Text>
          <Text style={styles.helpLine}>
            2 · In NFC Tools, Write → Add a record → URL/URI, and paste it.
          </Text>
          <Text style={styles.helpLine}>
            3 · Add a second record → Application, and enter this app&apos;s package. It has to be
            after the URL: Android reads them in order, and an application record placed first opens
            the app&apos;s icon instead of the tap.
          </Text>
          <Text style={styles.helpLine}>4 · Write, then tap the sticker once to verify.</Text>
          <Text style={styles.helpFoot}>
            The tap is what turns &quot;never tapped&quot; above into a time, so it is the check
            rather than a chore.
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function urlFor(origin: string, tagId: string): string {
  return origin ? `${origin.replace(/\/+$/, '')}/t/${tagId}` : `…/t/${tagId}`;
}

function nameOf(today: TodayResponse | null, tag: TagView): string {
  const match = today?.habits.find((entry) => entry.habit.key === tag.habit_key);
  if (!match) return tag.label ?? tag.habit_key ?? 'Unbound';
  return `${match.habit.icon ? `${match.habit.icon}  ` : ''}${match.habit.name}`;
}

function sinceLabel(instant: number): string {
  const minutes = Math.round((Date.now() - instant) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl },
  title: { color: colour.text, fontSize: 24, fontWeight: '600' },
  subtitle: { color: colour.muted, fontSize: 13, marginTop: -space.sm },
  notice: { color: colour.muted, fontSize: 12.5, lineHeight: 18 },

  card: {
    backgroundColor: colour.card,
    borderRadius: 13,
    padding: 13,
    gap: 7,
    borderWidth: 1,
    borderColor: colour.line,
  },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  name: { color: colour.text, fontSize: 15, fontWeight: '600', flex: 1 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colour.done },
  dotCold: { backgroundColor: '#3a3f47' },
  state: { color: colour.muted, fontSize: 11, ...tabular },

  tagId: { color: colour.muted, fontSize: 12, fontFamily: 'monospace' },
  url: {
    color: colour.dim,
    fontSize: 11,
    fontFamily: 'monospace',
    backgroundColor: colour.ground,
    borderWidth: 1,
    borderColor: '#1f232a',
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 8,
  },

  row: { flexDirection: 'row', alignItems: 'center' },
  spacer: { flex: 1 },
  pill: {
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  pillText: { color: colour.accent, fontSize: 12.5, fontWeight: '600' },

  help: { gap: space.sm },
  helpTitle: { color: colour.muted, fontSize: 13, fontWeight: '600' },
  chevron: { color: colour.dim, fontSize: 14 },
  helpBody: { gap: 7 },
  helpLine: { color: colour.muted, fontSize: 12.5, lineHeight: 18 },
  helpFoot: { color: colour.dim, fontSize: 11.5, lineHeight: 17 },
});

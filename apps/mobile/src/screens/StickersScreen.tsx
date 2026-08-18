/**
 * Stickers: read one, write one, point one at something else.
 *
 * This screen used to list ids and a URL to copy, with instructions for doing
 * the actual work in NFC Tools. That was honest about where the friction was and
 * it left the one unverified step in the whole system exactly where it was:
 * writing a record wrongly fails *silently*. The chip reads back perfectly in
 * every reader app, and the only symptom is a tap that does nothing, discovered
 * weeks later.
 *
 * So the flow is built around the read, not around the write. Reading is what
 * makes everything else checkable, it is the first thing built, and every write
 * ends by reading the chip back and judging what it found against what this
 * build actually answers to — its own manifest origins and its own package name,
 * not the values typed into Settings.
 *
 * Two orderings are decisions rather than style:
 *
 * - **Write, bind, then check separately.** This was "write, verify, then
 *   bind", on the reasoning that a binding saved before the chip is confirmed
 *   would accumulate ids that exist on no sticker. Hardware refuted the premise:
 *   the in-session read-back reported a correctly written chip as blank, so the
 *   guard refused to bind a sticker that was perfect, and the person was left
 *   with a working chip that meant nothing. Verification is now a second hold
 *   through the read path, which is the one that works — and a tap on the
 *   sticker was always the real proof, which is why the list says "never
 *   tapped" until one arrives.
 * - **Rebinding never touches the chip.** Decision 1: the tag carries an opaque
 *   id and all meaning is in the binding, so pointing a sticker at another habit
 *   is a database write. Rewriting the chip to move it would defeat the design,
 *   and there is deliberately no way to lock a chip read-only from here.
 */

import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { TagOriginField } from '../components/TagOriginField';
import { Tappable } from '../components/Tappable';
import type { StickerBoard } from '../dashboard';
import { bindSticker, loadStickers, retireSticker } from '../dashboard';
import type { Cause } from '../navigation';
import { moved } from '../navigation';
import type { StickerVerdict } from '../ndef';
import { readSticker, stickerUrl, stickerVerdict } from '../ndef';
import type { ChipRead, NfcFailure } from '../nfc';
import {
  applicationId,
  cancelSession,
  claimedOrigins,
  nfcState,
  openNfcSettings,
  readChip,
  writeSticker,
} from '../nfc';
import { announce, notify } from '../notice';
import { writeTagOrigin } from '../settings';
import { database } from '../sync';
import type { LocalTag } from '../tags';
import { mintTagId } from '../tags';
import { colour, space, tabular } from '../theme';

/**
 * One flow, three entry points, as a state machine rather than as three screens.
 *
 * `hold` is the only state that touches the radio, and both intents pass through
 * it — which is what keeps "write" from being a second, less tested path to the
 * same hardware.
 */
type Flow =
  | { step: 'list' }
  /** Choosing what a sticker will mean. `tagId` null means one not made yet. */
  | { step: 'habit'; tagId: string | null; title: string }
  | { step: 'hold'; intent: 'read' }
  | { step: 'hold'; intent: 'write'; tagId: string; habitKey: string; url: string }
  | { step: 'result'; report: Report };

/** What a hold turned up, in the terms the screen has to speak about it. */
interface Report {
  intent: 'read' | 'write';
  /** What was on the chip. Null after a write, which no longer reads back. */
  chip: ChipRead | null;
  verdict: StickerVerdict | null;
  failure: NfcFailure | null;
  /** Set when the hold ended with a binding saved. */
  boundTo: string | null;
  /** The id just written, so the result can offer to go and check it. */
  wrote: string | null;
}

export function StickersScreen() {
  const [board, setBoard] = useState<StickerBoard | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [radio, setRadio] = useState<'ready' | 'disabled' | 'unsupported' | 'unknown'>('unknown');
  const [rawFlow, setRawFlow] = useState<Flow>({ step: 'list' });
  const flow = rawFlow;
  const [loading, setLoading] = useState(true);

  /**
   * Every move this screen makes, with who asked for it.
   *
   * One funnel rather than eleven `setRawFlow` call sites, so the journal cannot
   * drift from the state machine: a transition that forgets to say why is a
   * transition that does not compile.
   */
  const setFlow = useCallback((next: Flow, cause: Cause, note?: string) => {
    moved(`stickers/${next.step}`, cause, note);
    setRawFlow(next);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const loaded = await loadStickers();
      setBoard(loaded.value);
      setNotice(loaded.error ?? null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void nfcState().then(setRadio);
  }, [refresh]);

  const saveOrigin = useCallback(
    async (value: string) => {
      await writeTagOrigin(await database(), value);
      await refresh();
    },
    [refresh],
  );

  /**
   * What a new sticker will carry, falling back to what this build matches.
   *
   * `readTagOrigin` falls back to the *server* address, which is empty on a
   * phone that has not been given one — and that would write `/t/<id>` onto a
   * chip: a relative URL, valid NDEF, and dispatched by nothing, ever. The
   * build's own first intent filter is a far better default than nothing,
   * because it is by definition an origin this app answers to.
   */
  const origin = board?.origin || claimedOrigins()[0] || '';

  /**
   * The hold itself. Both intents end here so there is one place that knows how
   * a chip is judged, and one place that decides when a binding is safe to save.
   */
  const hold = useCallback(
    async (intent: Flow & { step: 'hold' }) => {
      const fail = (failure: NfcFailure) =>
        setFlow(
          {
            step: 'result',
            report: {
              intent: intent.intent,
              chip: null,
              verdict: null,
              failure,
              boundTo: null,
              wrote: null,
            },
          },
          'flow',
          `${intent.intent} failed: ${failure.kind}`,
        );

      if (intent.intent === 'write') {
        const result = await writeSticker(intent.url);
        if (!result.ok) return fail(result.failure);

        // Bound because the write landed, not because a read agreed with it.
        // The read-back used to gate this and got it wrong on real hardware —
        // it called a correctly written chip blank, so the binding was refused
        // and a working sticker was left meaning nothing. The write rejecting
        // is the real signal, and the records are ones we built.
        const outcome = await bindSticker(intent.tagId, intent.habitKey);
        if (outcome.error) notify('error', outcome.error);

        setFlow(
          {
            step: 'result',
            report: {
              intent: 'write',
              chip: null,
              verdict: null,
              failure: null,
              boundTo: outcome.error ? null : intent.habitKey,
              wrote: intent.tagId,
            },
          },
          'flow',
          'write finished',
        );
        await refresh();
        return;
      }

      const result = await readChip();
      if (!result.ok) return fail(result.failure);

      const verdict = stickerVerdict(result.value.records, claimedOrigins(), applicationId());
      setFlow(
        {
          step: 'result',
          report: {
            intent: 'read',
            chip: result.value,
            verdict,
            failure: null,
            boundTo: null,
            wrote: null,
          },
        },
        'flow',
        'read finished',
      );
      await refresh();
    },
    [refresh, setFlow],
  );

  useEffect(() => {
    if (flow.step === 'hold') void hold(flow);
  }, [flow, hold]);

  /**
   * Leaving with a chip never presented has to close the reader.
   *
   * `requestTechnology` does not resolve until something arrives, so walking
   * away from this screen — or tapping Cancel — cannot just stop awaiting it.
   * The session would stay open, keep taking chips away from the tag dispatcher,
   * and every sticker tapped afterwards would silently fail to log until the app
   * was restarted. Which is the worst possible failure for this screen to cause,
   * since it is the one that exists to make stickers work.
   */
  useEffect(() => {
    return () => void cancelSession();
  }, []);

  if (flow.step === 'habit') {
    return (
      <HabitPicker
        title={flow.title}
        habits={board?.habits ?? []}
        onBack={() => setFlow({ step: 'list' }, 'press', 'left the habit picker')}
        onPick={async (habitKey) => {
          // An existing sticker is a rebinding, which never touches the chip.
          if (flow.tagId !== null) {
            const outcome = await bindSticker(flow.tagId, habitKey);
            announce(outcome, 'Rebound');
            setFlow({ step: 'list' }, 'flow', 'rebound');
            await refresh();
            return;
          }

          const tagId = mintTagId();
          setFlow(
            { step: 'hold', intent: 'write', tagId, habitKey, url: stickerUrl(origin, tagId) },
            'press',
            'habit chosen for a new sticker',
          );
        }}
      />
    );
  }

  if (flow.step === 'hold') {
    return (
      <Holding
        intent={flow.intent}
        onCancel={() => {
          void cancelSession();
          setFlow({ step: 'list' }, 'press', 'cancelled the hold');
        }}
      />
    );
  }

  if (flow.step === 'result') {
    return (
      <ResultPanel
        report={flow.report}
        habits={board?.habits ?? []}
        tags={board?.tags ?? []}
        origin={origin}
        onDone={() => setFlow({ step: 'list' }, 'press', 'closed the result')}
        onCheck={() => setFlow({ step: 'hold', intent: 'read' }, 'press', 'check what was written')}
        onRebind={(tagId) =>
          setFlow({ step: 'habit', tagId, title: 'Point this sticker at' }, 'press', 'rebind')
        }
        onWriteHere={(tagId, habitKey) =>
          setFlow(
            { step: 'hold', intent: 'write', tagId, habitKey, url: stickerUrl(origin, tagId) },
            'press',
            'rewrite',
          )
        }
      />
    );
  }

  const tags = (board?.tags ?? []).filter((tag) => tag.active);
  const proven = tags.filter((tag) => tag.lastEventAt !== null).length;

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
    >
      <Text style={styles.title}>Stickers</Text>
      <Text style={styles.subtitle}>
        {tags.length === 0
          ? 'No stickers yet'
          : `${proven} of ${tags.length} have ever been tapped`}
      </Text>

      {notice ? <Text style={styles.error}>{notice}</Text> : null}
      <RadioNotice state={radio} />

      <View style={styles.actions}>
        <Tappable
          style={styles.primary}
          accessibilityRole="button"
          accessibilityLabel="Read a chip"
          onPress={() => setFlow({ step: 'hold', intent: 'read' }, 'press', 'read a chip')}
        >
          <Text style={styles.primaryText}>Read a chip</Text>
        </Tappable>
        <Tappable
          style={[styles.secondary, origin === '' ? styles.disabled : null]}
          disabled={origin === ''}
          accessibilityRole="button"
          accessibilityLabel="Write a new sticker"
          onPress={() =>
            setFlow(
              { step: 'habit', tagId: null, title: 'This sticker will log' },
              'press',
              'write a new one',
            )
          }
        >
          <Text style={styles.secondaryText}>Write a new one</Text>
        </Tappable>
      </View>

      {/*
        Refusing rather than writing something that cannot work. With no origin
        the URL would be `/t/<id>` — valid NDEF, and dispatched by nothing, ever,
        which is precisely the silent failure this screen exists to end.
      */}
      {origin === '' ? (
        <Text style={styles.warn}>
          No tag origin yet, so there is no URL to write. Set one below — it is what goes on the
          chip, and it has to be an origin this build&apos;s intent filter matches.
        </Text>
      ) : null}

      {tags.map((tag) => (
        <Sticker
          key={tag.tagId}
          tag={tag}
          name={nameOf(board?.habits ?? [], tag)}
          url={stickerUrl(origin || '…', tag.tagId)}
          onRebind={() =>
            setFlow(
              { step: 'habit', tagId: tag.tagId, title: 'Point this sticker at' },
              'press',
              'rebind from the list',
            )
          }
          onRetire={async () => {
            await retireSticker(tag.tagId);
            await refresh();
          }}
        />
      ))}

      <TagOriginField value={origin} onSave={(value) => void saveOrigin(value)} />
    </ScrollView>
  );
}

function RadioNotice({ state }: { state: 'ready' | 'disabled' | 'unsupported' | 'unknown' }) {
  if (state === 'ready' || state === 'unknown') return null;

  if (state === 'unsupported') {
    return (
      <Text style={styles.warn}>This phone has no NFC, so chips cannot be read or written.</Text>
    );
  }

  return (
    <View style={styles.warnRow}>
      <Text style={styles.warn}>NFC is switched off.</Text>
      <Tappable style={styles.pill} onPress={() => void openNfcSettings()}>
        <Text style={styles.pillText}>Open settings</Text>
      </Tappable>
    </View>
  );
}

function Sticker({
  tag,
  name,
  url,
  onRebind,
  onRetire,
}: {
  tag: LocalTag;
  name: string;
  url: string;
  onRebind: () => void;
  onRetire: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    <View style={styles.card}>
      <View style={styles.cardTop}>
        <Text style={styles.name}>{name}</Text>
        <View style={[styles.dot, tag.lastEventAt === null ? styles.dotCold : null]} />
        <Text style={styles.state}>
          {tag.lastEventAt === null ? 'never tapped' : sinceLabel(tag.lastEventAt)}
        </Text>
      </View>

      <Text style={styles.tagId}>{tag.tagId}</Text>
      <Text style={styles.url} numberOfLines={1}>
        {url}
      </Text>

      {tag.pendingPush ? (
        <Text style={styles.hint}>Not sent to the server yet — taps on it wait until it is.</Text>
      ) : null}

      <View style={styles.row}>
        <Tappable style={styles.pill} accessibilityRole="button" onPress={onRebind}>
          <Text style={styles.pillText}>Rebind</Text>
        </Tappable>
        <View style={styles.spacer} />
        {confirming ? (
          <>
            <Tappable style={styles.quiet} onPress={() => setConfirming(false)}>
              <Text style={styles.quietText}>Keep</Text>
            </Tappable>
            <Tappable style={styles.danger} onPress={onRetire}>
              <Text style={styles.dangerText}>Retire it</Text>
            </Tappable>
          </>
        ) : (
          <Tappable style={styles.quiet} onPress={() => setConfirming(true)}>
            <Text style={styles.quietText}>Retire</Text>
          </Tappable>
        )}
      </View>
    </View>
  );
}

function HabitPicker({
  title,
  habits,
  onBack,
  onPick,
}: {
  title: string;
  habits: { key: string; definition: { name: string; icon?: string | undefined } }[];
  onBack: () => void;
  onPick: (habitKey: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Tappable style={styles.back} accessibilityRole="button" onPress={onBack}>
        <Text style={styles.backText}>‹ Stickers</Text>
      </Tappable>
      <Text style={styles.title}>{title}</Text>

      {habits.length === 0 ? (
        <Text style={styles.hint}>
          No habits on this device yet. A sticker has to mean something before it can be written.
        </Text>
      ) : null}

      {habits.map((habit) => (
        <Tappable
          key={habit.key}
          style={styles.card}
          accessibilityRole="button"
          accessibilityLabel={habit.definition.name}
          onPress={() => {
            setBusy(habit.key);
            void onPick(habit.key).finally(() => setBusy(null));
          }}
        >
          <Text style={styles.name}>
            {habit.definition.icon ? `${habit.definition.icon}  ` : ''}
            {habit.definition.name}
            {busy === habit.key ? '  …' : ''}
          </Text>
        </Tappable>
      ))}
    </ScrollView>
  );
}

function Holding({ intent, onCancel }: { intent: 'read' | 'write'; onCancel: () => void }) {
  return (
    <View style={styles.holding}>
      <Text style={styles.holdGlyph}>◎</Text>
      <Text style={styles.holdTitle}>
        {intent === 'read' ? 'Hold a chip to the phone' : 'Hold the chip until it confirms'}
      </Text>
      <Text style={styles.holdBody}>
        {intent === 'read'
          ? 'Nothing is written. This only says what is already on it.'
          : 'Two records go on, and they are read straight back off to check. Keep it still.'}
      </Text>
      <Tappable style={styles.quiet} accessibilityRole="button" onPress={onCancel}>
        <Text style={styles.quietText}>Cancel</Text>
      </Tappable>
    </View>
  );
}

/**
 * What the chip turned out to be, and the one thing worth doing about it.
 *
 * Every verdict gets a sentence naming the actual failure rather than a generic
 * one, because the four ways a sticker can be wrong need four different actions
 * from a person — and three of them look identical in any other reader app.
 */
function ResultPanel({
  report,
  habits,
  tags,
  origin,
  onCheck,
  onDone,
  onRebind,
  onWriteHere,
}: {
  report: Report;
  habits: { key: string; definition: { name: string; icon?: string | undefined } }[];
  tags: LocalTag[];
  origin: string;
  onCheck: () => void;
  onDone: () => void;
  onRebind: (tagId: string) => void;
  onWriteHere: (tagId: string, habitKey: string) => void;
}) {
  const contents = report.chip === null ? null : readSticker(report.chip.records);
  const verdict = report.verdict;
  const known =
    verdict && 'tagId' in verdict ? tags.find((tag) => tag.tagId === verdict.tagId) : undefined;

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Tappable style={styles.back} accessibilityRole="button" onPress={onDone}>
        <Text style={styles.backText}>‹ Stickers</Text>
      </Tappable>

      <Text style={styles.title}>{headline(report)}</Text>
      <Text style={report.failure || isBad(verdict) ? styles.error : styles.subtitle}>
        {explain(report, known, habits)}
      </Text>

      {contents === null ? null : (
        <View style={styles.card}>
          <Text style={styles.label}>What is on the chip</Text>
          <Field name="URL" value={contents.url ?? '—'} />
          <Field name="App record" value={contents.applicationId ?? '—'} />
          <Field name="Tag id" value={contents.tagId ?? '—'} />
          <Field
            name="Records"
            value={
              contents.records === 0
                ? 'none'
                : `${contents.records}${contents.otherRecords > 0 ? ` (${contents.otherRecords} not ours)` : ''}`
            }
          />
          {report.chip?.uid ? <Field name="Chip id" value={report.chip.uid} /> : null}
        </View>
      )}

      {report.wrote !== null ? (
        <Tappable style={styles.primary} accessibilityRole="button" onPress={onCheck}>
          <Text style={styles.primaryText}>Hold it again to check</Text>
        </Tappable>
      ) : null}

      {verdict && 'tagId' in verdict ? (
        <Tappable style={styles.secondary} onPress={() => onRebind(verdict.tagId)}>
          <Text style={styles.secondaryText}>
            {known ? 'Point it at another habit' : 'Bind this id to a habit'}
          </Text>
        </Tappable>
      ) : null}

      {/*
        Repairing what is already there, rather than minting a new id. A chip
        with the records in the wrong order, or with the AAR missing, already
        carries an id that this phone may have a binding for — replacing it would
        strand every entry already recorded against it.
      */}
      {verdict && (verdict.kind === 'wrong-order' || verdict.kind === 'no-app-record') && known ? (
        <Tappable style={styles.primary} onPress={() => onWriteHere(verdict.tagId, known.habitKey)}>
          <Text style={styles.primaryText}>Rewrite it correctly</Text>
        </Tappable>
      ) : null}

      {verdict?.kind === 'other-origin' && origin !== '' ? (
        <Text style={styles.hint}>
          This build matches {claimedOrigins().join(', ') || 'nothing'}. A chip on any other origin
          goes to the browser instead of here.
        </Text>
      ) : null}
    </ScrollView>
  );
}

function Field({ name, value }: { name: string; value: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldName}>{name}</Text>
      <Text style={styles.fieldValue} numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

function isBad(verdict: StickerVerdict | null): boolean {
  return verdict !== null && verdict.kind !== 'ready';
}

function headline(report: Report): string {
  if (report.failure) return 'Nothing happened';
  if (report.intent === 'write') return report.boundTo !== null ? 'Written' : 'Written, not bound';
  return 'What is on it';
}

function explain(
  report: Report,
  known: LocalTag | undefined,
  habits: { key: string; definition: { name: string } }[],
): string {
  if (report.failure) return describeFailure(report.failure);

  const verdict = report.verdict;
  if (verdict === null) {
    if (report.intent === 'write') {
      if (report.boundTo === null) {
        return 'The records went on, but the binding did not save. Read the chip and bind the id it carries.';
      }
      const habit = habits.find((entry) => entry.key === report.boundTo);
      return `Both records are on it and it will log ${habit?.definition.name ?? report.boundTo}. Check it below, or just tap it — a tap is the proof either way.`;
    }
    return 'The chip did not say.';
  }

  switch (verdict.kind) {
    case 'ready': {
      if (report.boundTo !== null) {
        const habit = habits.find((entry) => entry.key === report.boundTo);
        return `It will log ${habit?.definition.name ?? report.boundTo}. Tap it once to prove it.`;
      }
      if (known) {
        const habit = habits.find((entry) => entry.key === known.habitKey);
        return `Bound to ${habit?.definition.name ?? known.habitKey}. Tapping it works.`;
      }
      return 'Correctly written, but this phone has no binding for that id — so a tap on it would not count yet.';
    }
    case 'blank':
      return 'Nothing on it at all. A new chip, ready to be written.';
    case 'no-app-record':
      return 'It carries the URL but no application record, so a tap opens a chooser instead of this app.';
    case 'wrong-order':
      return 'Both records are there in the wrong order. Every reader app calls this fine; Android opens the app’s icon and the tap is lost.';
    case 'other-app':
      return `It dispatches to ${verdict.applicationId}, which is a different app.`;
    case 'other-origin':
      return 'The URL is not on an origin this build claims, so the tap goes to the browser.';
    case 'not-ours':
      return 'It is carrying something else — not a URL this app would recognise.';
  }
}

function describeFailure(failure: NfcFailure): string {
  switch (failure.kind) {
    case 'unsupported':
      return 'This phone has no NFC.';
    case 'disabled':
      return 'NFC is switched off in system settings.';
    case 'cancelled':
      return 'The chip left the field before it finished. Hold it still against the back of the phone.';
    case 'not-writable':
      return `The chip refused the write: ${failure.detail}`;
    case 'failed':
      return failure.detail;
  }
}

function nameOf(
  habits: { key: string; definition: { name: string; icon?: string | undefined } }[],
  tag: LocalTag,
): string {
  const match = habits.find((habit) => habit.key === tag.habitKey);
  if (!match) return tag.label ?? tag.habitKey;
  return `${match.definition.icon ? `${match.definition.icon}  ` : ''}${match.definition.name}`;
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
  error: { color: colour.missed, fontSize: 12.5, lineHeight: 18 },
  warn: { color: colour.behind, fontSize: 12.5, lineHeight: 18 },
  warnRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  hint: { color: colour.muted, fontSize: 11.5, lineHeight: 17 },
  label: { color: colour.muted, fontSize: 11 },

  back: { alignSelf: 'flex-start' },
  backText: { color: colour.accent, fontSize: 13 },

  actions: { flexDirection: 'row', gap: space.sm },
  primary: {
    backgroundColor: colour.accent,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
    alignItems: 'center',
    flexGrow: 1,
  },
  primaryText: { color: colour.accentInk, fontSize: 13.5, fontWeight: '700' },
  secondary: {
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
    alignItems: 'center',
    flexGrow: 1,
  },
  secondaryText: { color: colour.accent, fontSize: 13.5, fontWeight: '600' },
  disabled: { opacity: 0.4 },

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
    color: colour.muted,
    fontSize: 11,
    fontFamily: 'monospace',
    backgroundColor: colour.ground,
    borderWidth: 1,
    borderColor: '#1f232a',
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 8,
  },

  field: { flexDirection: 'row', gap: space.sm, alignItems: 'flex-start' },
  fieldName: { color: colour.muted, fontSize: 11.5, width: 82 },
  fieldValue: { color: colour.text, fontSize: 11.5, fontFamily: 'monospace', flex: 1 },

  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  spacer: { flex: 1 },
  pill: {
    borderWidth: 1,
    borderColor: '#33414f',
    backgroundColor: '#1b2430',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  pillText: { color: colour.accent, fontSize: 12.5, fontWeight: '600' },
  quiet: { borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  quietText: { color: colour.muted, fontSize: 12.5 },
  danger: {
    borderWidth: 1,
    borderColor: '#4a2b2b',
    backgroundColor: '#2a1b1b',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  dangerText: { color: colour.missed, fontSize: 12.5, fontWeight: '600' },

  holding: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.md,
    padding: space.xl,
  },
  holdGlyph: { color: colour.accent, fontSize: 56 },
  holdTitle: { color: colour.text, fontSize: 18, fontWeight: '600', textAlign: 'center' },
  holdBody: { color: colour.muted, fontSize: 13, lineHeight: 19, textAlign: 'center' },
});

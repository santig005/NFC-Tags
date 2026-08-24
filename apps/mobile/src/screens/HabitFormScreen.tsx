/**
 * Creating and editing a habit.
 *
 * Until now there was no way to do either from anywhere: the routes existed on
 * the server and nothing could reach them, so changing a goal meant editing a
 * profile file and re-seeding — which mints a *new* account and orphans every
 * event already recorded. Goals are meant to grow, and the seed cannot grow them.
 *
 * Two things this screen is careful about, both from goals-that-evolve §3:
 *
 *  - **The type is asked first and says it cannot be taken back.** It fixes the
 *    shape of the schedule, so changing it later would move every window the
 *    habit ever produced to a different date key and orphan its history.
 *  - **Only the fields that generate windows ask about dates.** Editing a name
 *    must not prompt for an effective date: a rename applies retroactively,
 *    because it is the same habit. Being asked "from when?" for a typo teaches
 *    people to ignore the question when it matters.
 *
 * The decisions themselves live in `habitForm.ts`, where they can be tested;
 * this file is the widgets.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';
import { useCallback, useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { Tappable } from '../components/Tappable';
import { TimeField } from '../components/TimeField';
import { TimeListField } from '../components/TimeListField';
import { loadHabits, saveHabit, setArchived } from '../dashboard';
import type { HabitDraft, HabitType } from '../habitForm';
import {
  fieldsFor,
  HABIT_TYPES,
  keyFrom,
  offsetChoices,
  offsetLabel,
  toDefinition,
  toDraft,
  touchesPlan,
} from '../habitForm';
import { formatTimeList, parseTimeList } from '../localTime';
import { colour, space } from '../theme';

const REMINDER_MODES: { mode: 'at' | 'offsets'; label: string; hint: string }[] = [
  { mode: 'at', label: 'At set times', hint: 'The same hour every day it applies.' },
  {
    mode: 'offsets',
    label: 'Around each deadline',
    hint: 'Follows the window, so a day split into several is nudged several times.',
  },
];

const WEEKDAYS = [
  { day: 1, label: 'M' },
  { day: 2, label: 'T' },
  { day: 3, label: 'W' },
  { day: 4, label: 'T' },
  { day: 5, label: 'F' },
  { day: 6, label: 'S' },
  { day: 7, label: 'S' },
];

const blank = (type: HabitType): HabitDraft => ({
  key: '',
  name: '',
  icon: '',
  type,
  unit: '',
  targetValue: '',
  stepValue: '',
  opensAt: '08:00',
  dueAt: '20:00',
  times: '08:00',
  everyDays: '7',
  targetCount: '3',
  daysOfWeek: [],
  active: true,
  // A new habit nudges by default. The opposite default would make the app a
  // tally: the reminder is what the product is for, and asking somebody to go
  // and switch it on is asking them to know that.
  remindersOn: true,
  reminderMode: type === 'count' ? 'offsets' : 'at',
  reminderTimes: ['20:00'],
  reminderOffsets: [0],
  reminderMaxPerDay: '',
  healthRecord: 'none',
  carried: {},
});

export function HabitFormScreen({
  habitKey,
  today,
  onBack,
}: {
  /** Null when creating. */
  habitKey: string | null;
  today: string;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState<HabitDraft>(blank('count'));
  const [original, setOriginal] = useState<HabitDefinition | null>(null);
  const [archived, setArchivedAt] = useState<number | null>(null);
  const [taken, setTaken] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [effectiveFrom, setEffectiveFrom] = useState(today);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      const habits = (await loadHabits()).value ?? [];
      setTaken(habits.map((habit) => habit.key));

      const existing = habits.find((habit) => habit.key === habitKey);
      if (existing) {
        setDraft(toDraft(existing.definition));
        setOriginal(existing.definition);
        setArchivedAt(existing.archivedAt);
      }
    })();
  }, [habitKey]);

  const fields = fieldsFor(draft.type);
  const editing = original !== null;

  const set = useCallback(
    <K extends keyof HabitDraft>(field: K, value: HabitDraft[K]) =>
      setDraft((current) => ({ ...current, [field]: value })),
    [],
  );

  // Whether this edit is a statement about days, computed from the draft as it
  // stands. Only then is the date question worth showing.
  const candidate = toDefinition({
    ...draft,
    key: draft.key || keyFrom(draft.name, taken),
  });
  const asksAboutDates =
    editing && candidate.ok && original !== null && touchesPlan(original, candidate.definition);

  const save = async () => {
    const key = draft.key || keyFrom(draft.name, taken);
    const result = toDefinition({ ...draft, key });

    if (!result.ok) {
      setProblems(result.problems);
      return;
    }

    setSaving(true);
    try {
      // A rename owns every date, so it goes on the first plan rather than
      // opening a new one — otherwise every cosmetic edit would litter the
      // record with a version that changes nothing.
      const outcome = await saveHabit(result.definition, asksAboutDates ? effectiveFrom : today);
      if (outcome.error) {
        setProblems([outcome.error]);
        return;
      }
      onBack();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Tappable style={styles.back} onPress={onBack}>
        <Text style={styles.backText}>‹ Habits</Text>
      </Tappable>

      <Text style={styles.title}>{editing ? draft.name || 'Habit' : 'New habit'}</Text>

      {!editing ? (
        <View style={styles.group}>
          <Text style={styles.groupTitle}>What kind</Text>
          <Text style={styles.note}>
            This is the one choice here that cannot be changed later — it decides the shape of
            everything the habit records.
          </Text>
          {HABIT_TYPES.map((entry) => (
            <Tappable
              key={entry.type}
              style={[styles.option, draft.type === entry.type ? styles.optionOn : null]}
              onPress={() => setDraft({ ...blank(entry.type), name: draft.name, icon: draft.icon })}
            >
              <Text style={styles.optionLabel}>{entry.label}</Text>
              <Text style={styles.optionHint}>{entry.hint}</Text>
            </Tappable>
          ))}
        </View>
      ) : null}

      <View style={styles.group}>
        <Text style={styles.groupTitle}>Name</Text>
        <Field label="Name" value={draft.name} onChange={(value) => set('name', value)} />
        <Field label="Icon" value={draft.icon} onChange={(value) => set('icon', value)} />
        {editing ? (
          <Text style={styles.note}>
            A new name applies to its whole history — it is the same habit.
          </Text>
        ) : null}
      </View>

      <View style={styles.group}>
        <Text style={styles.groupTitle}>What it asks for</Text>

        {fields.unit ? (
          <Field label="Unit" value={draft.unit} onChange={(value) => set('unit', value)} />
        ) : null}
        {fields.target ? (
          <Field
            label={draft.type === 'limit' ? 'Daily limit' : 'Daily target'}
            value={draft.targetValue}
            onChange={(value) => set('targetValue', value)}
            numeric
          />
        ) : null}
        {fields.step ? (
          <Field
            label="One entry is worth"
            value={draft.stepValue}
            onChange={(value) => set('stepValue', value)}
            numeric
          />
        ) : null}
        {fields.hours ? (
          <View style={styles.row}>
            <TimeField
              label="From"
              value={draft.opensAt}
              onChange={(value) => set('opensAt', value)}
            />
            <TimeField
              label="Until"
              value={draft.dueAt}
              onChange={(value) => set('dueAt', value)}
            />
          </View>
        ) : null}
        {draft.type === 'fixed_times' ? (
          <TimeListField
            label="At these times"
            times={parseTimeList(draft.times)}
            onChange={(times) => set('times', formatTimeList(times))}
            empty="A habit at fixed times needs at least one."
          />
        ) : null}
        {fields.interval ? (
          <Field
            label={draft.type === 'periodic' ? 'Every how many days' : 'Times per week'}
            value={draft.type === 'periodic' ? draft.everyDays : draft.targetCount}
            onChange={(value) =>
              set(draft.type === 'periodic' ? 'everyDays' : 'targetCount', value)
            }
            numeric
          />
        ) : null}

        {fields.daysOfWeek ? (
          <View>
            <Text style={styles.label}>Days it runs</Text>
            <View style={styles.days}>
              {WEEKDAYS.map((entry, index) => {
                const on = draft.daysOfWeek.includes(entry.day);
                return (
                  <Tappable
                    key={`${entry.day}-${index}`}
                    style={[styles.day, on ? styles.dayOn : null]}
                    onPress={() =>
                      set(
                        'daysOfWeek',
                        on
                          ? draft.daysOfWeek.filter((day) => day !== entry.day)
                          : [...draft.daysOfWeek, entry.day].sort(),
                      )
                    }
                  >
                    <Text style={[styles.dayText, on ? styles.dayTextOn : null]}>
                      {entry.label}
                    </Text>
                  </Tappable>
                );
              })}
            </View>
            <Text style={styles.note}>None selected means every day.</Text>
          </View>
        ) : null}

        {asksAboutDates ? (
          <View style={styles.dates}>
            <Field label="From which day" value={effectiveFrom} onChange={setEffectiveFrom} />
            <Text style={styles.note}>
              Days before this keep what they were asked for. A date in the past is an assertion
              about the past, and it can change whether those days count as done.
            </Text>
          </View>
        ) : null}
      </View>

      <View style={styles.group}>
        <View style={styles.row}>
          <Text style={styles.groupTitle}>Remind me</Text>
          <Switch
            value={draft.remindersOn}
            onValueChange={(value) => set('remindersOn', value)}
            accessibilityLabel="Remind me about this habit"
          />
        </View>

        {draft.remindersOn ? (
          <>
            <View style={styles.modes}>
              {REMINDER_MODES.map((entry) => (
                <Tappable
                  key={entry.mode}
                  style={[
                    styles.option,
                    draft.reminderMode === entry.mode ? styles.optionOn : null,
                  ]}
                  onPress={() => set('reminderMode', entry.mode)}
                >
                  <Text style={styles.optionLabel}>{entry.label}</Text>
                  <Text style={styles.optionHint}>{entry.hint}</Text>
                </Tappable>
              ))}
            </View>

            {draft.reminderMode === 'at' ? (
              <TimeListField
                label="At"
                times={draft.reminderTimes}
                onChange={(times) => set('reminderTimes', times)}
                empty="Nothing will be sent until there is a time here."
              />
            ) : (
              <View>
                <Text style={styles.label}>Relative to when it is due</Text>
                <View style={styles.offsets}>
                  {offsetChoices(draft.reminderOffsets).map((minutes) => {
                    const on = draft.reminderOffsets.includes(minutes);
                    return (
                      <Tappable
                        key={minutes}
                        style={[styles.offset, on ? styles.dayOn : null]}
                        onPress={() =>
                          set(
                            'reminderOffsets',
                            on
                              ? draft.reminderOffsets.filter((value) => value !== minutes)
                              : [...draft.reminderOffsets, minutes].sort(
                                  (left, right) => left - right,
                                ),
                          )
                        }
                      >
                        <Text style={[styles.dayText, on ? styles.dayTextOn : null]}>
                          {offsetLabel(minutes)}
                        </Text>
                      </Tappable>
                    );
                  })}
                </View>
              </View>
            )}

            <Field
              label="At most, per day (blank for no limit)"
              value={draft.reminderMaxPerDay}
              onChange={(value) => set('reminderMaxPerDay', value)}
              numeric
            />
            <Text style={styles.note}>
              Quiet hours still apply, and a window that is already satisfied is never nudged about.
            </Text>
          </>
        ) : (
          <Text style={styles.note}>Tracked and never mentioned. The history still counts it.</Text>
        )}
      </View>

      {fields.unit ? (
        <View style={styles.group}>
          <View style={styles.row}>
            <Text style={styles.groupTitle}>Also record in Health Connect</Text>
            <Switch
              value={draft.healthRecord === 'hydration'}
              onValueChange={(on) => set('healthRecord', on ? 'hydration' : 'none')}
              accessibilityLabel="Also record this habit in Health Connect"
            />
          </View>
          <Text style={styles.note}>
            {draft.healthRecord === 'hydration'
              ? 'Each entry is written as water, in millilitres, and removed again if you undo it. Needs a unit of ml or L.'
              : 'Off. Nothing about this habit leaves the phone for Health Connect.'}
          </Text>
        </View>
      ) : null}

      {editing ? (
        <View style={styles.group}>
          <View style={styles.row}>
            <Text style={styles.label}>Active</Text>
            <Switch value={draft.active} onValueChange={(value) => set('active', value)} />
          </View>
          <Text style={styles.note}>
            Paused, not removed: still configured, simply asking nothing for now.
          </Text>
        </View>
      ) : null}

      {problems.length > 0 ? (
        <View style={styles.problems}>
          {problems.map((problem) => (
            <Text key={problem} style={styles.problem}>
              {problem}
            </Text>
          ))}
        </View>
      ) : null}

      <Tappable style={styles.save} onPress={() => void save()} disabled={saving}>
        <Text style={styles.saveText}>
          {saving ? 'Saving…' : editing ? saveLabel(asksAboutDates, effectiveFrom) : 'Create habit'}
        </Text>
      </Tappable>

      {editing ? (
        <Tappable
          style={styles.archive}
          onPress={() =>
            void (async () => {
              await setArchived(draft.key, archived === null);
              onBack();
            })()
          }
        >
          <Text style={styles.archiveText}>
            {archived === null ? 'Archive this habit' : 'Bring it back'}
          </Text>
        </Tappable>
      ) : null}

      {editing && archived === null ? (
        <Text style={styles.note}>
          Archiving keeps its history. You can bring it back. Nothing here erases what a day
          recorded, which is why there is no delete.
        </Text>
      ) : null}
    </ScrollView>
  );
}

/**
 * The button says what it will do, including the span it claims.
 *
 * Editing Tuesday's target sets a plan effective Tuesday, which owns Wednesday
 * onward too. That is correct and it is *not* what a person expects from a form
 * they opened to change one number, so the button says it rather than a dialog
 * asking afterwards.
 */
function saveLabel(asksAboutDates: boolean, from: string): string {
  return asksAboutDates ? `Ask for this from ${from} onward` : 'Save';
}

function Field({
  label,
  value,
  onChange,
  numeric,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  numeric?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        keyboardType={numeric ? 'numeric' : 'default'}
        autoCapitalize="none"
        placeholderTextColor={colour.dim}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.lg, paddingTop: space.xl, gap: space.md, paddingBottom: space.xl * 2 },
  back: { alignSelf: 'flex-start', paddingVertical: space.xs },
  backText: { color: colour.muted, fontSize: 14 },
  title: { color: colour.text, fontSize: 22, fontWeight: '600' },
  group: {
    backgroundColor: colour.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colour.line,
    padding: 14,
    gap: space.md,
  },
  groupTitle: { color: colour.text, fontSize: 14, fontWeight: '600' },
  field: { gap: space.xs, flex: 1 },
  label: { color: colour.muted, fontSize: 12 },
  input: {
    backgroundColor: colour.ground,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colour.line,
    color: colour.text,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
  },
  row: { flexDirection: 'row', gap: space.md, alignItems: 'center' },
  option: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colour.line,
    padding: 10,
    gap: 2,
  },
  optionOn: { borderColor: colour.accent, backgroundColor: colour.cardQuiet },
  optionLabel: { color: colour.text, fontSize: 14, fontWeight: '600' },
  optionHint: { color: colour.dim, fontSize: 11 },
  days: { flexDirection: 'row', gap: 6, marginTop: space.xs },
  modes: { gap: space.sm },
  offsets: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: space.xs },
  offset: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colour.line,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  day: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: colour.line,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayOn: { backgroundColor: colour.accent, borderColor: colour.accent },
  dayText: { color: colour.muted, fontSize: 13 },
  dayTextOn: { color: colour.accentInk, fontWeight: '600' },
  dates: { gap: space.xs, borderTopWidth: 1, borderTopColor: colour.line, paddingTop: space.md },
  note: { color: colour.dim, fontSize: 11, lineHeight: 16 },
  problems: { gap: space.xs },
  problem: { color: colour.missed, fontSize: 12 },
  save: {
    backgroundColor: colour.accent,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  saveText: { color: colour.accentInk, fontSize: 15, fontWeight: '600' },
  archive: { alignItems: 'center', paddingVertical: space.md },
  archiveText: { color: colour.muted, fontSize: 14 },
});

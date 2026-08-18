/**
 * Three tabs and two screens that stack on top of them.
 *
 * Deliberately no navigation library. `react-navigation` brings
 * `react-native-screens` and `react-native-safe-area-context`, both native, and
 * every native dependency here costs a `prebuild` and a Gradle build on a
 * machine where that is measured in minutes — plus another `ContentProvider` on
 * the startup path the tap is measured against. For five destinations with no
 * shared transitions, a discriminated union in `useState` is the whole feature.
 *
 * What a library would have given for free and is written out here: Android's
 * back button unwinds the stack instead of leaving the app, and syncing runs
 * when the app returns to the foreground.
 */

import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { AppState, BackHandler, StyleSheet, Text, View } from 'react-native';
import { Snackbar } from './components/Snackbar';
import { Tappable } from './components/Tappable';
import { moved } from './navigation';
import { prepareNotifications } from './notifications';
import { ensureNotificationPermission } from './permissions';
import { DayScreen } from './screens/DayScreen';
import { DiagnosticsScreen } from './screens/DiagnosticsScreen';
import { HabitFormScreen } from './screens/HabitFormScreen';
import { HabitScreen } from './screens/HabitScreen';
import { HabitsScreen } from './screens/HabitsScreen';
import { HistoryScreen } from './screens/HistoryScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { StickersScreen } from './screens/StickersScreen';
import { TodayScreen } from './screens/TodayScreen';
import { syncNow } from './sync';
import { colour } from './theme';

type Tab = 'today' | 'history' | 'stickers' | 'settings';

/** A screen pushed over the tabs. `null` means the tab itself is showing. */
type Stacked =
  /** `localDate` absent means today. Present opens that day's entries. */
  | { screen: 'habit'; habitKey: string; localDate?: string }
  | { screen: 'diagnostics' }
  | { screen: 'day'; localDate: string }
  /** Null `habitKey` means creating rather than editing. */
  | {
      screen: 'habitForm';
      habitKey: string | null;
      effectiveFrom?: string;
      from?: 'habits' | 'day';
    }
  | { screen: 'habits' }
  | null;

const TABS: { key: Tab; label: string; glyph: string }[] = [
  { key: 'today', label: 'Today', glyph: '◧' },
  { key: 'history', label: 'History', glyph: '▤' },
  { key: 'stickers', label: 'Stickers', glyph: '◎' },
  { key: 'settings', label: 'Settings', glyph: '⚙' },
];

export function App() {
  const [tab, setTab] = useState<Tab>('today');
  const [stacked, setStacked] = useState<Stacked>(null);
  /**
   * Bumped to make a screen remount and refetch.
   *
   * "Cheaper and more predictable than threading a refresh callback through
   * every screen" is what this used to say, and it is true right up until a
   * screen holds something a remount destroys. Two of them do — a habit form
   * holds what is being typed, and Stickers holds an open radio session — so
   * neither is keyed on this any more. See `renderScreen`.
   */
  const [generation, setGeneration] = useState(0);

  const refresh = useCallback(() => setGeneration((value) => value + 1), []);

  // Before the first sync, because that sync registers the day's alarms and an
  // alarm posted into a channel that was never created is dropped in silence.
  // Both are guarded: neither is a reason for the app not to open.
  useEffect(() => {
    void prepareNotifications()
      .then(() => ensureNotificationPermission())
      .catch(() => undefined);
  }, []);

  // The moment a tap most often needs sending: the sticker was tapped, the
  // browser was never involved, and this is the first time JavaScript has run
  // since. Also the moment the dashboard is most likely to be wrong.
  //
  // Two triggers, and the first one was missing. `AppState` fires on a
  // *transition*, and a cold start has none: the app is already `active` by the
  // time this listener exists, so nothing was emitted and nothing synced until
  // the app had been backgrounded and reopened at least once. That is precisely
  // the tap's own path — tap, spool, open the app — which meant the case this
  // was written for was the one it did not cover.
  useEffect(() => {
    const sync = () =>
      void syncNow()
        .catch(() => undefined)
        .then(refresh);

    sync();

    const subscription = AppState.addEventListener('change', (state) => {
      // Recorded whatever it leads to. A foreground transition is the most
      // common thing that moves this app without anybody touching it — an
      // activity taking focus, a notification shade, the screen waking — and
      // until it was written down it was indistinguishable from a bug.
      moved(`app: ${state}`, 'system');
      if (state === 'active') sync();
    });
    return () => subscription.remove();
  }, [refresh]);

  /**
   * One answer to "back", for both buttons.
   *
   * §1.13: the hardware button did `setStacked(null)` unconditionally while the
   * on-screen one returned a habit's entries to the day they were opened from.
   * So History → 3 March → Water → hardware back landed on Today, losing the day
   * being corrected — which the comment beside the on-screen handler called "the
   * one thing this must not do". Two implementations of one rule is how a rule
   * gets kept in one of them.
   *
   * Returns whether anything was unwound, which is exactly what `BackHandler`
   * wants: false lets Android close the app rather than trapping someone in a
   * screen with no way out.
   */
  const goBack = useCallback((): boolean => {
    if (stacked === null) {
      if (tab === 'today') return false;
      setTab('today');
      return true;
    }

    if (stacked.screen === 'habit' && stacked.localDate !== undefined) {
      // Back to the day it was opened from, not out to the tabs.
      setStacked({ screen: 'day', localDate: stacked.localDate });
    } else if (stacked.screen === 'habitForm' && stacked.from === 'habits') {
      // Editing a goal reached through Settings returns to the list it came
      // from; one reached from a past day returns to the tabs, because landing
      // in Settings would lose the day being looked at.
      setStacked({ screen: 'habits' });
    } else {
      setStacked(null);
    }

    moved(stacked.screen, 'back', 'unwound one level');
    refresh();
    return true;
  }, [stacked, tab, refresh]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', goBack);
    return () => subscription.remove();
  }, [goBack]);

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.body}>{renderScreen()}</View>

      {/* Above the tab bar, so a confirmation is never below the fold. §1.5. */}
      <Snackbar />

      <View style={styles.tabbar}>
        {TABS.map((entry) => (
          <Tappable
            key={entry.key}
            style={styles.tab}
            accessibilityRole="tab"
            accessibilityLabel={entry.label}
            accessibilityState={{ selected: tab === entry.key }}
            onPress={() => {
              moved(entry.key, 'press', 'tab bar');
              setStacked(null);
              setTab(entry.key);
              if (entry.key === 'today') refresh();
            }}
          >
            <Text style={[styles.tabGlyph, tab === entry.key ? styles.tabOn : null]}>
              {entry.glyph}
            </Text>
            <Text style={[styles.tabLabel, tab === entry.key ? styles.tabOn : null]}>
              {entry.label}
            </Text>
          </Tappable>
        ))}
      </View>
    </View>
  );

  function renderScreen() {
    if (stacked?.screen === 'habit') {
      return (
        <HabitScreen
          key={`habit-${stacked.habitKey}-${stacked.localDate ?? 'today'}-${generation}`}
          habitKey={stacked.habitKey}
          {...(stacked.localDate === undefined ? {} : { localDate: stacked.localDate })}
          onBack={goBack}
        />
      );
    }

    if (stacked?.screen === 'diagnostics') {
      return <DiagnosticsScreen onBack={goBack} />;
    }

    if (stacked?.screen === 'habits') {
      return (
        <HabitsScreen
          key={`habits-${generation}`}
          onOpen={(habitKey) => setStacked({ screen: 'habitForm', habitKey, from: 'habits' })}
          onCreate={() => setStacked({ screen: 'habitForm', habitKey: null, from: 'habits' })}
        />
      );
    }

    if (stacked?.screen === 'habitForm') {
      return (
        <HabitFormScreen
          // Same reason, different cargo: this one holds what is being typed, and a
          // sync arriving mid-edit wiped the form.
          key={`habit-form-${stacked.habitKey ?? 'new'}`}
          habitKey={stacked.habitKey}
          today={stacked.effectiveFrom ?? localToday()}
          onBack={goBack}
        />
      );
    }

    if (stacked?.screen === 'day') {
      return (
        <DayScreen
          key={`day-${stacked.localDate}-${generation}`}
          localDate={stacked.localDate}
          onBack={goBack}
          onEditGoal={(habitKey, effectiveFrom) =>
            setStacked({ screen: 'habitForm', habitKey, effectiveFrom, from: 'day' })
          }
          onOpenEntries={(habitKey) =>
            setStacked({ screen: 'habit', habitKey, localDate: stacked.localDate })
          }
        />
      );
    }

    if (tab === 'history') {
      return (
        <HistoryScreen
          key={`history-${generation}`}
          onOpenDay={(localDate) => setStacked({ screen: 'day', localDate })}
        />
      );
    }

    if (tab === 'stickers') {
      // Deliberately not keyed on `generation`. A background sync bumps it, and
      // remounting this screen mid-flow cancels the NFC session it has open —
      // so holding a chip while a sync landed aborted the write and dropped the
      // person back on the list, with an error that named nothing. It refreshes
      // itself on mount and after every hold, so it never needed the remount.
      return <StickersScreen key="stickers" />;
    }
    if (tab === 'settings') {
      return (
        <SettingsScreen
          onOpenDiagnostics={() => setStacked({ screen: 'diagnostics' })}
          onOpenHabits={() => setStacked({ screen: 'habits' })}
          onChanged={refresh}
        />
      );
    }

    return (
      <TodayScreen
        key={`today-${generation}`}
        onOpenHabit={(habitKey) => setStacked({ screen: 'habit', habitKey })}
      />
    );
  }
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colour.ground, paddingTop: 32 },
  body: { flex: 1 },
  tabbar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: colour.line,
    paddingTop: 9,
    paddingBottom: 14,
  },
  tab: { flex: 1, alignItems: 'center', gap: 3 },
  tabGlyph: { color: colour.dim, fontSize: 16 },
  tabLabel: { color: colour.dim, fontSize: 10.5 },
  tabOn: { color: colour.accent },
});

/**
 * Today, as the device reads it.
 *
 * Only a default for the form's "from which day" field, so the device's own zone
 * is the honest source: it is what the person tapping is living in, and the
 * profile's zone is already applied everywhere a date has to be *computed*.
 */
function localToday(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

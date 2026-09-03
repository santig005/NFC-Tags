# What the app looks like, and what it does to the person using it

**Date:** 2026-08-16
**Status:** steps 1 and 2 of §6 are **done** (2026-08-17), plus §1.9, §1.10 and
§1.13. Each fixed finding is marked **FIXED** in place; read the marks before
fixing anything here again.
**Method:** every file in `apps/mobile/src/screens/`, `components/`, `App.tsx`,
`SyncPanel.tsx`, `theme.ts`, `dashboard.ts`, `day.ts`, `month.ts`, `labels.ts`
read directly, plus the paths they call into. Contrast ratios computed from the
literal values in the tree. No file was modified.

Companion to [what-the-engine-gets-wrong.md](./what-the-engine-gets-wrong.md)
and [what-two-engines-cost.md](./what-two-engines-cost.md). This one is
**independent of [retiring-the-server.md](./retiring-the-server.md)** — nothing
below is fixed, changed or made worse by deleting the server. It is the largest
of the three by count.

Facts that anchored several findings, each verified by grep across `src/` on
2026-08-16: **zero** `accessibilityLabel` or `accessibilityRole`; **zero**
`Animated` or `LayoutAnimation`; **zero** `android_ripple` or pressed-state
styles; **zero** `Alert` or `Modal` — there is no confirmation dialog anywhere in
the app; **one** `hitSlop`; no `KeyboardAvoidingView`; no
`keyboardShouldPersistTaps`; no `SafeAreaView`; no haptics dependency.

Three of those have moved. `components/Tappable.tsx` is now the app's only
pressable — ripple, pressed state and an 8dp hit slop by default rather than
opt-in, because the finding was that every place needing it had forgotten it —
and `keyboardShouldPersistTaps` is on all nine scroll views. Labels and roles
exist on the paths that were touched rather than everywhere; §3.5 is still open.
There is still no dialog primitive, which is why §1.12 and §1.14 are still open
and why the Stickers screen's one destructive action confirms in place instead.

---

## 1. Grave

Ordered roughly by how often a person meets them.

### 1.1 No press feedback on any of the ~30 `Pressable`s — **FIXED** (2026-08-17)
Every screen. A card, a pill, a tab, a calendar day — none of them move when
touched. On a path that can block for ten seconds (§1.2) there is no way to tell
a registered tap from an ignored one, so people tap again.
**Fix:** `android_ripple={{ color: '#ffffff18' }}` on card-shaped pressables and
`style={({pressed}) => [s.pill, pressed && {opacity:.6, transform:[{scale:.97}]}]}`
on pills. One shared `Tappable` covers all of them.

### 1.2 The primary action blocks for up to ten seconds in the app's normal state — **FIXED** (2026-08-17)
`dashboard.ts:220-257` → `packages/client/src/queue.ts:157-183` →
`api.ts:207-236`. `queue.tap()` stores durably and then **awaits the network**;
`logManual` only writes the local row after that await returns. `sync.ts:379-384`
never passes `timeoutMs`, so the 10 s default applies. With the server
unreachable — the declared normal state — the pill shows `…` for ten seconds and
the number does not move.
**Fix:** write `recordLocalEvent` *before* the send attempt so the count moves in
<50 ms and let the network result only upgrade the message; pass
`timeoutMs: 2500`, since the destination is on the LAN.

### 1.3 Failed writes are silent — **FIXED** (2026-08-17)
`TodayScreen.tsx:83-97`, `HabitScreen.tsx:69-81`, `StickersScreen.tsx:36-47`,
`DiagnosticsScreen.tsx:33-43` — all `try/finally`, no `catch`, all invoked as
`void fn()`. `logManual`/`undoEntry` genuinely can reject. When they do, `finally`
clears `busy`, the pill returns to normal, nothing is shown and nothing changed.
**Fix:** one `useAction()` hook owning busy + error + a retry affordance.

### 1.4 An error is rendered in the success colour — **FIXED** (2026-08-17)
`TodayScreen.tsx:90` sets `flash` from `outcome.error ?? outcome.message`;
`TodayScreen.tsx:387` styles `flash` with `colour.done`. "Not set up yet…"
appears in green, in the same slot as "Water recorded". `HabitScreen.tsx:74` has
the same conflation into a neutral grey.
**Fix:** carry `{ tone: 'ok'|'warn'|'error', text }` rather than a bare string.

### 1.5 The confirmation is usually off-screen — **FIXED** (2026-08-17)
`TodayScreen.tsx:137` renders `flash` at the top of the ScrollView. Logging the
fourth card down puts the confirmation above the fold. With eight habits that is
the common case.
**Fix:** a bottom-anchored snackbar in `App.tsx`, above the tab bar,
auto-dismissing. The same surface serves `HabitScreen`, `HabitFormScreen` and
`SyncPanel`.

### 1.6 `flash` and `copied` never clear — **FIXED** (2026-08-17)
`TodayScreen.tsx:46,90,137` — nothing ever sets `flash` back to null.
`StickersScreen.tsx:33,60,128` — `copied` is never reset, and only one card can
ever show it. This morning's "not sent yet" is still asserting itself at
midnight.

### 1.7 Every form eats the first tap after typing — **FIXED** (2026-08-17)
No `keyboardShouldPersistTaps` anywhere; React Native's default is `'never'`, so
the tap that dismisses the keyboard is not delivered. Type "300", press **Add** —
the keyboard closes and nothing happens. `HabitScreen.tsx:125-152`,
`TagOriginField`, `SyncPanel`, `HabitFormScreen`: every form in the app.
**Fix:** `keyboardShouldPersistTaps="handled"` on all five ScrollViews.

### 1.8 `HabitFormScreen` overwrites what is being typed
`HabitFormScreen.tsx:83-95`. No loading state, and `setDraft(toDraft(...))` fires
whenever the async load resolves. Opening an existing habit renders
`blank('count')` — empty name, default times, the *wrong type's* fields — you
begin editing, and the load lands and wipes it. The load's `error` is discarded.
`TagOriginField.tsx:27-29` solves this exact problem correctly in three lines.

### 1.9 `HabitScreen` says "Today" while showing a past day — **FIXED** (2026-08-17)
`HabitScreen.tsx:92` (`‹ Today`), `:158` (`Today · {n} entries`), `:162`
(`Nothing logged today.`) are hardcoded and never read `localDate`. History →
3 March → Water reads "Today · 2 entries" under a title saying *Tuesday, 3
March* — on the screen where entries get deleted.

### 1.10 The day strip collapses to nothing on any past day — **FIXED** (2026-08-17)
`HabitScreen.tsx:57` calls `dayAxis(today.value, Date.now())`, and `day.ts:128-131`
folds `now` into the axis. For 3 March viewed in August the axis spans five
months, so every window renders at ~0.6 % width pinned left. The person sees an
empty rail and concludes nothing was recorded.
**Fix:** pass the day's own reference instant, not `Date.now()`.

### 1.11 Settings can hang on an infinite spinner
`SyncPanel.tsx:57-77` — `load()` has no `try/catch` and is called as `void load()`,
so `phase` stays `'loading'`. If `database()` (which runs migrations) throws, the
one screen that exists to diagnose a broken app shows a bare `ActivityIndicator`
forever, with no timeout and no retry.

### 1.12 Archiving reports success when it failed
`HabitFormScreen.tsx:295-307` awaits `setArchived` and **discards its outcome**
(`dashboard.ts:444-451` catches internally and returns `{ error }`), then
navigates away. It is also instantly destructive with no confirmation.

### 1.13 Hardware back and on-screen back go to different places — **FIXED** (2026-08-17)
`App.tsx:84-99` does `setStacked(null)` unconditionally;
`App.tsx:136-145` returns `HabitScreen` to `{screen:'day', localDate}`. History →
3 March → Water → hardware back lands on the Today tab. The comment at
`App.tsx:137-138` says losing the day being corrected "is the one thing this must
not do" — the on-screen button honours it, the hardware button does not.
**Fix:** one `goBack()` that the `BackHandler` calls.

### 1.14 Unsaved form edits are discarded silently
`App.tsx:106-125` renders the tab bar over every stacked screen including
`HabitFormScreen`, and `:111-114` does `setStacked(null)` with no guard. Brushing
the tab bar loses a half-filled habit. There is no dialog primitive in the app to
warn with.

### 1.15 A ~19dp target nested inside a card that navigates elsewhere
`DayScreen.tsx:141-145` — "Change what Water asked for…" is a 12px line with
`paddingTop: 4` and no hit slop, inside `DayScreen.tsx:109-112`, a card whose
press opens the entries list. A few pixels off and you get a different screen,
with no press feedback (§1.1) to say which.

---

## 2. Medium

- **No loading state on five screens, which render confident wrong content
  first.** `TodayScreen.tsx:182-185` shows **"0 of 0 done"**;
  `DayScreen.tsx:100-104` shows **"Nothing applied on this day."**;
  `StickersScreen.tsx:73-76` shows **"No stickers yet"**; `HabitScreen.tsx:98`
  shows the raw slug. Only `HabitsScreen.tsx:69` and `DiagnosticsScreen.tsx:71`
  guard their empty state with `&& !loading`.
- **No error state offers a retry.** `TodayScreen.tsx:133`,
  `HistoryScreen.tsx:95`, `DayScreen.tsx:106`, `HabitsScreen.tsx:57`,
  `StickersScreen.tsx:78`, `HabitScreen.tsx:155` are all a bare `<Text>`. The only
  recovery is to guess that pull-to-refresh exists — and it is invisible when the
  content is one line.
- **Today's error is rendered *as* the empty state**, so it is invisible whenever
  there is data (`TodayScreen.tsx:131-135`), and a real failure looks like "you
  have no habits".
- **Today's empty state points at a workflow that no longer exists.**
  `TodayScreen.tsx:133`: "Create one on the server and pull to refresh." There has
  been an in-app create flow since `HabitFormScreen` landed. No call to action.
- **Pending work is invisible outside Settings.** `SyncPanel` is mounted only by
  `SettingsScreen.tsx:27`. A week of unsent taps looks like a completely normal
  Today screen. Under [retiring-the-server.md](./retiring-the-server.md) this
  changes meaning rather than going away: it becomes "no backup has been taken".
- **Three `AppState` listeners fire on the same foreground event** —
  `App.tsx:78`, `SyncPanel.tsx:83`, `TodayScreen.tsx:77`. With Settings open,
  foregrounding runs two concurrent full syncs.
- **`SyncPanel`'s setup phase has no cancel** (`SyncPanel.tsx:156-158`); the only
  exit is to save settings you did not want to change.
- **Destructive actions are instant and unconfirmed.** `HabitScreen.tsx:200-204`
  (the `×`), `HabitFormScreen.tsx:295-307` (archive), `DiagnosticsScreen.tsx:102-110`
  ("Clear samples", irreversible). The `×` is sharpest: re-adding produces a
  different `client_event_id` at a different timestamp — not the same record.
  **Fix:** a 5-second undo snackbar rather than a confirm dialog.
- **Every navigation is a full remount.** `App.tsx:129-225` returns a different
  component per branch. History paged back to January, open a day, press back:
  you are on August again, at the top. Scroll position is always lost.
- **No navigation state survives process death** (`App.tsx:52-53`), and this app
  is *relaunched by NFC taps* by design.
- **No safe-area handling** — `App.tsx:229` hardcodes `paddingTop: 32` and `:236`
  `paddingBottom: 14`. `StatusBar.currentHeight` is in RN core and needs no
  native dependency.
- **Fixed pixel dimensions break under font scaling.** `HabitFormScreen.tsx:396-404`
  (34×34 weekday circles), `HabitScreen.tsx:278` (`width: 46` for `HH:MM`),
  `App.tsx:238-241` (no min height on the tab bar). At 130 % the glyphs clip.
- **"Not today" habits are the only rows that cannot be opened** —
  `TodayScreen.tsx:300-308` renders them as inert comma-joined prose.
- **Dates and times are hand-typed free text** (`HabitFormScreen.tsx:200-211`,
  `:253-257`), with feedback only after pressing save.
- **`autoCapitalize="none"` is applied to the habit's Name**
  (`HabitFormScreen.tsx:352`), so "water" stays lowercase everywhere.
- **`RefreshControl` spins when a button is pressed** — `TodayScreen.tsx:48-55`
  drives `refreshing` from the same `loading` flag every fetch sets.

---

## 3. Cosmetic — and this is the "make it prettier" section

### 3.1 There is no design system, only three tokens
`theme.ts` exports `colour` (21 values), `space` (5) and `tabular`. No radius
scale, no type scale, no elevation, no component tokens. Measured consequences:

| | |
|---|---|
| Card radius | `12` in Day/Habits/HabitForm/Diagnostics/TracePanel/SyncPanel, `13` in Today/Stickers/TagOrigin/Settings |
| Card padding | `13` in four screens, `14` in six |
| Card gap | `4, 5, 6, 7, 8, 9` and `space.md` — six literals plus a token, one relationship |
| Radii in use | 2, 3, 4, 7, 8, 10, 12, 13, 17, 999 |
| Font sizes in use | 9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 14, 15, 16, 17, 20, 22, 24, 30 |
| Screen titles | 30, 24, 22, 20 — four sizes for one role |
| Section headers | declared identically at `TodayScreen:421`, `HabitScreen:261`, `SettingsScreen:60`, then contradicted at `HabitsScreen:144` and `HabitFormScreen:371` |

**`space` is decorative**: the scale is 4/8/12/16/24 and the paddings actually
used are 13, 14, 9, 7, 6, 3, 2. Almost nothing lands on it.

`SyncPanel.tsx:260-295` imports nothing from the theme and redeclares the palette
as literals, four of them *near-misses* of the real tokens (`#f5f6f7` vs
`colour.text` `#f2f4f6`; `#7e858c` vs `colour.muted` `#878e97`; `#23262c` vs
`colour.line` `#272b33`). Four greys now exist for "secondary text".

The same pill is written verbatim three times (`TodayScreen:409-416`,
`StickersScreen:232-239`, `TagOriginField:87-96`) with two colours that are in no
theme. There are four different "primary button" shapes.

**Fix:** add `radius`, a seven-step `text` scale and a `surface` group to
`theme.ts`, then `components/Card.tsx`, `Pill.tsx`, `ScreenTitle.tsx`,
`SectionTitle.tsx`, `BackBar.tsx`. That last one alone deletes four identical
back-button style blocks.

### 3.2 Four visual languages for one fact
Window/day status is drawn as a time-positioned strip (`DayStrip`), an 18×6 fixed
pip (`DayScreen.tsx:119-126`), a 6×6 round pip (`HistoryScreen`) and a full-width
ribbon tick (`TodayScreen:204-213`). `DayScreen`'s is the only one that discards
the time axis the whole design is built on.

### 3.3 Contrast — the explanatory layer of the app fails AA

| pair | ratio | |
|---|---|---|
| `text` on `ground` / `card` | 17.1 / 15.8:1 | pass |
| `muted` on `ground` / `card` | 5.7 / 5.3:1 | pass |
| **`dim #636a73` on `ground` / `card`** | **3.45 / 3.18:1** | **fails** |
| `accent` / `done` / `behind` / `missed` on `ground` | 9.0–13.5:1 | pass |
| **`#6b7178` on `card`** (Diagnostics notes, 10px) | **3.53:1** | **fails** |
| **`#5c6167` placeholder** (`SyncPanel:118`) | **3.02:1** | **fails** |

`colour.dim` at sizes 10–11.5 is used for the inactive tab labels
(`App.tsx:239-240`), every note and hint, the `until` deadline label, `streak`,
all three uppercase section headers, the `DayStrip` end labels and
`HabitScreen`'s empty state.
**Fix:** lighten `dim` to about `#7a828c` (~4.6:1) and raise the smallest sizes
from 10/10.5 to 11.

Non-text contrast, where three graphics carry meaning at ratios that cannot be
seen:

- **`track #1a1d22` on `card #181a1f` = 1.03:1.** The day strip's rail is
  *literally invisible* on a Today card; only the filled segments render. The
  theme comment at `theme.ts:18-22` argues the rail and an empty window must be
  clearly different — the rail-versus-*card* pairing was never checked.
- `trackSegment` on `track` = **1.67:1** (needs 3:1). A pending window barely reads.
- `line` on `ground` = **1.33:1**, and it is the fill for the "open" ribbon tick
  (`TodayScreen:353`) and the "today" ring in History (`HistoryScreen:190`). The
  most common state in the headline is invisible, and "today" is unmarked.

### 3.4 Hit targets — one of thirteen is compliant — **FIXED** (2026-08-17)

Android's guideline is 48dp. Measured: the `×` undo ~44–48 (the only one, and it
has the app's single `hitSlop`); tab bar ~55; **log pill ~31**; Copy URL ~31;
Save origin ~31; "Add" ~35; "Log one" ~36; month arrows ~37; weekday toggle
34×34; "Change server or token" ~26; "How to write one" ~16; DayScreen goal link
~19.
**Fix:** `hitSlop={8}` on every one of them. It costs nothing visually and is the
cheapest accessibility win available.

### 3.5 Screen readers get nothing
No `accessibilityLabel`, `Role`, `Hint`, `State` or `accessible` anywhere.
TalkBack reads the tab bar as four unlabelled glyphs (`◧ ▤ ◎ ⚙`), the undo
control as the character "×" with no indication of which entry, the calendar as
bare numbers with the status pip unreadable, and `DayStrip` as nothing at all —
it is pure `View`s, so the entire picture of the day is invisible.

### 3.6 Locale is already mixed
`TodayScreen:342`, `DayScreen:184`, `HistoryScreen:158` use
`toLocaleDateString(undefined, …)` — device locale — while every surrounding
string is hardcoded English. On a Spanish phone Today reads **"lunes, 16 de
agosto"** above **"3 of 7 done"**. Pluralisation is hand-rolled in nine places.
`src/labels.ts` is the NFC tag-name cache, not a copy module, and the name
misleads.

---

## 4. Motion — the five that would earn their place

There is none today; `RefreshControl` is the only moving pixel. All five use
React Native core — no dependency, no prebuild. Keep everything under 400 ms.

1. **The log press → the number moving.** *(highest leverage by a wide margin.)*
   Press-in `scale: 0.96` over 80 ms with a light haptic; the pill label
   crossfades to a check; the card's `DayStrip` segment grows its fill over
   240 ms ease-out; the headline count-up runs 320 ms. All of it fires from the
   *local* write (§1.2's fix), so it happens in ~40 ms and the network result
   only amends the snackbar later.
2. **List reordering after a log.** `day.ts:87` re-sorts by urgency, so the card
   just touched teleports into "Done today" and the eye loses it. One
   `LayoutAnimation.configureNext(…280ms…)` before `setState`, plus a 500 ms
   border flash on the row that moved.
3. **Screen transitions, to teach the hand-rolled stack.** Stacked screens slide
   `translateX: 40 → 0` with a fade over 220 ms; tab switches cross-fade over
   120 ms with **no** translation, so the two gestures feel categorically
   different. One `Animated.View` in `App.tsx`, `useNativeDriver: true`.
4. **The sync/backup indicator, built *as* motion.** A dot on the Settings glyph
   pulsing while work is in flight, settling to an amber count, then a 400 ms
   `scale 1 → 1.4 → 0` when the queue empties. That 400 ms is the only moment the
   app ever gets to say "everything is safe", and today it says it as a static
   sentence buried in Settings.
5. **The `now` marker in `DayStrip`.** `TodayScreen.tsx:70` ticks every 60 s, so
   the marker teleports. Drive `left` with a 60 s linear `Animated.timing` and
   give it a soft pulse when a window enters its last fifteen minutes. That is
   what turns the strip from a chart into the "the day is running out" signal its
   own docblock claims it is.

*Runner-up:* the `×` undo should collapse its row with `LayoutAnimation` and
strike the text through over 200 ms.

---

## 5. What is already good, and should not be lost in a refactor

- **The offline model is right, and it is the hardest thing here.** `Fetched<T>`
  (`dashboard.ts:44-50`) carries value + `fetchedAt` + `stale` + `error` and
  **never throws to a screen**. `loadEntries` reads the *local* log specifically
  so the newest entry — the one most likely to be the mistake — is deletable
  before anyone else has heard of it.
- **`SyncPanel.headline()` (`:240-258`) fixes a bug class most teams never name.**
  The title read the queue and the detail read the log, so "Everything is on the
  server" sat above "3 not on the server yet" — both true by their own
  definition. One ordered function, worst first, all answering the same question.
- **`freshnessOf` / `noticeFor` (`day.ts:196-266`)** turn "is this screen lying
  about which day it is" into a tested pure function, after a real incident.
- **`DayStrip` plus the shared `dayAxis`** is a better design than the progress
  bar every competitor ships: it answers "which one did I miss" and "how much day
  is left", neither of which a percentage can. `stripSaysSomething`
  (`day.ts:150-160`) suppressing an all-day window is restraint that usually gets
  skipped.
- **The copy is unusually thoughtful.** *"A day with no record is not a day you
  failed"* (`HistoryScreen:134-137`); *"Kept, not deleted"* (`HabitsScreen:82-85`);
  the save button reading **"Ask for this from 2026-08-16 onward"** instead of
  "Save" (`HabitFormScreen:328-330`). Stating consequences on the control rather
  than in a dialog afterwards is a real principle, applied consistently.
- **The semantic palette is the right structure** — `behind`/`missed`/`done`
  deliberately separate from `accent`, and all four clear AA comfortably. The
  problems are in the greys and the surfaces, not the semantics.
- **`byUrgency` (`day.ts:87-98`)** sorts by state, then deadline, then name — and
  that last tiebreak is what stops rows wobbling between refreshes. Everyone
  forgets it.
- **`tabular` nums on every number that changes** (14 places). Small, correct,
  rarely done.
- **`boundsFor` (`month.ts:91-97`)** derives the calendar's range from the habits'
  own creation dates instead of an arbitrary horizon.
- **Hardware back is handled at all**, and `App.tsx:96` returns `false` so Android
  can close the app rather than trapping the user. §1.13 is a divergence, not an
  absence.

**The diagnosis is not that the interface is badly thought out.** Each screen
solved its own problem well. What is missing is a *system*: no screen inherited
the decisions of the one before it.

---

## 6. Suggested order

1. ~~**The two-line fixes that touch every screen** — `keyboardShouldPersistTaps`
   (§1.7), `hitSlop` (§3.4), press feedback (§1.1).~~ **Done 2026-08-17.**
2. ~~**The logging path, which is the app** — local write first (§1.2), visible
   errors (§1.3, §1.4), the snackbar (§1.5, §1.6).~~ **Done 2026-08-17.**
3. ~~**The past-day screen, which is currently wrong twice** — §1.9, §1.10.~~
   **Done 2026-08-17.**
4. **Navigation correctness** — §1.13 is done; **§1.14 is not**, but what it was
   waiting for now exists: `components/TimeField.tsx` carries the app's first
   `Modal`, built for the time wheel and reusable as the confirm dialog §1.14 and
   §1.12 both need.
5. **Make pending work visible** — §2, and rewrite it as "backup" once
   [retiring-the-server.md](./retiring-the-server.md) step 2 lands.
6. **The token pass** — §3.1, which makes everything after it cheaper. It has
   grown by one screen: Stickers was rewritten around the chip reader and
   redeclares the same card, pill and back-bar shapes as everything else.
   §3.3's two invisible graphics — the rail at 1.03:1 against a card, and
   `trackSegment` at 1.67:1 against the rail — belong to this pass and were
   deliberately left alone, because the palette cannot carry two stacked 3:1
   steps from a near-black card and choosing what gives is a design decision
   rather than a lint fix.
7. **Motion**, in the order of §4.
8. **The accessibility label sweep** — §3.5. Partly started: `Tappable` call
   sites on the paths touched carry roles and labels, and `DayStrip` — which
   TalkBack previously read as nothing at all — now describes itself. The sweep
   is still owed everywhere else. The tracker grid arrived after this list was
   written and is owed it too: a grid of marks with no text in it is the worst
   case for a screen reader, and each cell knows exactly what it means.

Out of that order, and deliberately: **the tracker grid, 2026-08-25**. It is
§7.4's answer, and it jumped the queue because it is what the app was for — the
paper tracker it was copied from — and because it could be built without the
dialog primitive steps 4 and 5 are both waiting on.

---

## 7. A second pass on hardware, 2026-08-23

Found by driving the installed release build on the phone rather than by reading
the source, which is why none of it appears above. Recorded here as a dated
addition instead of being folded into §1–§3, so the original audit stays
readable as the thing it was.

### 7.1 Times were typed, and the data shows it — **FIXED**
Every time in the habit form was a `TextInput`. `localTimeSchema` accepts `8:00`
as readily as `08:00`, so the habits list read "Once a day, before 8:00" beside
"At 05:00" for two habits configured the same way. `TimeField` and
`TimeListField` replace the inputs with a wheel and a set of chips, and
`normaliseLocalTime` repairs a stored value as it passes through.

### 7.2 Reminders had no screen at all — **FIXED**
The form asked for a name, an icon, hours, days and active. Nothing about when
the habit nudges — which is the product's whole promise, and which
`retiring-the-server.md` had just made local. Configuring one meant editing a
seed file and re-seeding, which mints a new account.

### 7.3 The month takes seconds to draw — **ROUTED AROUND** (2026-08-25)
`HistoryScreen` was still blank three seconds after the tab was pressed and had
rendered by twelve. `loadMonth` runs `computeHistory` across the whole range on
the JS thread every time the tab is opened, with no memo between visits. The
`RefreshControl` spinner sits over the month title while it waits, so the state
reads as broken rather than as busy — it needs a `progressViewOffset`, and the
month needs to not be recomputed from scratch on every visit.

The two grid modes do not go through `computeHistory` at all: `grid.ts` is two
queries against the windows table for the whole screen, whatever the range and
however many habits are in it, because a cell wants four columns and not a
streak walk. **The calendar mode is untouched** — it still calls `loadMonth`,
still recomputes on every visit, and still puts the spinner over the title. So
the tab has a fast shape now and its default one is still the slow one, which is
a smaller defect than it was and the same defect.

### 7.4 The calendar says the same thing about every day — **ANSWERED, in a different shape** (2026-08-25)
Every day with any record draws the same amber pip, so a day that finished 8 of 9
and a day that finished 1 of 9 are indistinguishable, and the footnote reads
"0 of N days complete this month" for a month of real work. The pip has three
states and the middle one absorbs almost everything. It also counts today as
incomplete before today is over. Gradation — fill, or intensity — is the fix, and
it belongs with the token pass in §3.1.

The gradation exists, in the daily grid rather than in the pip. A cell has six
states, `partial` is drawn as the share of it that was filled, `pending` is a
date not over yet rather than a failure, and `unknown` — nothing recorded — is
drawn differently from `off`, a date the habit was not being asked for. The
column footers say what share of the *judged* dates were complete and print an
em dash where there is nothing to divide, which is the "0 of N" complaint
answered at its root: the denominator was the bug, not the numerator. **The
calendar's own pip is unchanged and still has three states**, and is still owed
the token pass — what landed was a second view beside it, not a repaint of it.

### 7.5 "in 1.4 h"
`TodayScreen` prints hours as a decimal. Nobody reads 1.4 h as an hour and
twenty-five minutes; four cards showing "in 9.7 h" also say less than one card
saying "by midnight". Either a clock time or hours and minutes.

### 7.6 Settings says "Everything is on the server"
It is the header of the sync card, and under `retiring-the-server.md` it is
false: the phone holds the only authoritative copy, and the server is becoming a
place backups are kept. The screen is where somebody would go to find that out,
so it is the worst place for it to be wrong. §2's rewrite covers this.

### 7.7 The spike's notification channel ships in release
`reminder.spike` appears in the app's Android notification settings beside
`habit-reminders` and `tap.v2`. A channel cannot be deleted once created, only
hidden, so the fix is for the spike not to create one in a release build.

### 7.8 A unit stored in the plural reads "+ 1 sessions"
The schema comments say units are written in the singular and pluralised against
the count, and the form's Unit field says nothing about it. The rule lives where
only somebody reading the schema will find it, which is the wrong side of the
screen for a rule the person has to follow.

### 7.9 A settings card that prints one line per delivered tap
Draining thirty taps rendered thirty lines of server response inside the sync
card — "500 ml of 2 L · 1.5 L behind" thirty times, pushing everything else off
the screen. Each line is useful when there is one; as a list it is a log where a
summary belongs. Worth a count and the last one, with the rest behind a tap.

### 7.10 The headline, and one thing that was tried and rejected
`1 of 9 done` counts habits whose every window today is settled. It is accurate
and it is the weakest number available: a `count` habit contributes 0 or 1, so
progress inside one is invisible, and habits due at end of day cannot move it
until they move, so for most of the day it measures the clock.

**Counting windows instead was built, run on a phone, and reverted.** It fixed
the number and broke the screen: water alone has three windows, so the ribbon
above the cards drew three marks in three colours for one habit beside one mark
for each of the other eight — describing the shape of one habit's schedule
rather than the shape of the day. Being behind is one fact about one habit and
wants to be said once.

What it was reaching for is still unsolved. The state moved onto the card's own
left edge instead (amber behind, red missed, nothing for a card with nothing to
say), which costs no extra marks and fixed a separate defect on the way: an
urgent card used to be drawn with an amber ring whether it was late or already
lost, so the one distinction worth making was the one the treatment could not
make.

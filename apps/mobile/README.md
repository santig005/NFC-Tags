# `apps/mobile` — the instant tap

Three things live here, and they are deliberately separate.

**The app**, which is what a person opens. Four tabs — Today, History,
Stickers, Settings — with a habit, a past day, the habit list and its form stacked
over them. No navigation
library: `react-navigation` brings two native dependencies, and every one of
those costs a `prebuild`, a Gradle build, and another startup `ContentProvider`
on the path the tap is measured against. For this few destinations a discriminated
union in `useState` is the whole feature.

| Screen | What it is for |
|---|---|
| Today | The day at a glance, ordered by what needs attention. One press logs an entry with the amount already filled in |
| A habit | Its day drawn as windows, the entries behind it, and an × on each one. This is where undo finally has a surface |
| History | A month as a calendar, or as a daily or weekly grid. Opening a day is how it gets corrected |
| Stickers | Writes a sticker, reads it back to check it, and shows whether each one has ever been tapped |
| Settings | Server, token, tag origin, habits and goals — and Diagnostics, where the stopwatch now lives |

The day is drawn as a **strip** rather than a bar, because that is the shape the
engine has always had: a habit is a handful of concrete opportunities laid out in
time, and the useful questions are which one was missed and how much day is left.
Windows are positioned by the engine's own instants, so a habit type the
component has never heard of still renders — a deadline is one long window near
the end of its day, a weekly quota is a week with sessions where they happened.

The day is computed on the phone from its own database. The server is a laptop on the
same Wi-Fi, so "unreachable" is this app's normal state rather than its failure mode.
What a new install does need is one successful sync: the profile — timezone, day
start, quiet hours — only arrives that way, and until it does Today has nothing to
compute from.

**The tap path**, which is real: `TapActivity` captures a tap into a spool file,
and JS ingests it into a SQLite queue and sends it. Nothing about a tap touches
the network at the moment it happens. Ingest and sync run when the app opens, when it
returns to the foreground, and in a periodic background job
([background.ts](src/background.ts)). Android runs that job every 15 minutes at best,
so **a tap can take that long to count if the app is not opened.**

Point it at a server the first time it runs: the origin (`http://…:8787`, no
path) and a device token from `pnpm seed` or `pnpm pair`. Both are typed in and
stored in the app's own database rather than baked into the build — the server is
a laptop on DHCP and a token is a secret. Both survive reinstalling the APK.

> **A release build cannot speak plain HTTP unless it is told to.** Android has
> blocked cleartext by default since API 28 and Expo's template grants it in the
> *debug* manifest only, so a debug build reaches a laptop on the LAN and a
> release build silently cannot — `fetch` throws, the queue reads it as being
> offline, and taps pile up with nothing on screen saying why.
> [withTapHarness.js](plugins/withTapHarness.js) now emits a network security
> config permitting cleartext for the tap host alone, and only when
> `NFC_TAGS_TAP_ORIGIN` is `http`. An `https` origin gets no exception at all.

**The stopwatch**, which has answered its question — 109 ms perceived on a Pixel
9a — and stays because the question comes back every time the startup path
changes. It now lives in *Settings → Diagnostics* rather than on the front page:
medians and `attachBaseContext` are the right thing to show an engineer holding a
phone against a sticker and the wrong thing to show someone who opened the app to
find out about their day. Everything below is about that.

> **A sticker carrying only an `http://` URL costs two taps.** Confirmed on
> a Pixel 9a: `NfcDispatcher` logs `matched Web link - prompting user` and shows a
> confirmation even with this app installed and matching the URI exactly, because
> every browser also claims `NDEF_DISCOVERED` for `http`. The Stickers screen
> therefore writes a second record, an Android Application Record, which sends the
> tap straight to this app. See
> [research.md](../../docs/research.md) §3.

**The question.** A tap has to land in milliseconds. The plan is a plain Kotlin
`Activity` that writes one file and finishes, inside an Expo app. That activity
never starts the JavaScript runtime — but Expo's `Application` still runs on a
cold start, and nobody knows what that costs on real hardware.

**The budget.** ~300 ms *perceived*, cold: from Android's NFC dispatch to the
confirmation appearing. The app's own work is the subset of that which can be
attacked; Android's tag dispatch is the rest, and it belongs to nobody here.

---

## What is measured

The native side records instants and never computes. All arithmetic happens in
[src/marks.ts](src/marks.ts), where it is pure and unit-tested — a harness that
did its own subtraction inside the window it measures would be lying about the
number it reports.

| Mark | Recorded in |
|---|---|
| process start | `Process.getStartElapsedRealtime()` |
| `attachBaseContext` | [InstrumentedApplication.kt](android-src/InstrumentedApplication.kt) |
| `Application.onCreate` entry | same |
| `Application.onCreate` exit | same |
| `TapActivity.onCreate` | [TapActivity.kt](android-src/TapActivity.kt) |
| id generated | same |
| spool file written and renamed | same |
| toast requested | same |
| `finish()` called | same |

The gaps are what matter:

| Gap | What is inside it |
|---|---|
| process start → `attachBaseContext` | zygote fork, class loading, `Application` constructed |
| `attachBaseContext` → `onCreate` | **the startup `ContentProvider`s.** No guard inside `onCreate` can avoid these — they run before it. Only a separate process can |
| `Application.onCreate` | **Expo and React Native initialising. The number that decides** |
| `onCreate` → activity start | the framework launching `TapActivity` |
| the rest | the tap's own work: an id, a file, a toast |

The metrics are written **after `finish()`**, on purpose, and into their own
directory rather than into the spool — so the experiment can be deleted without
touching the format of a real tap.

---

## Prerequisites

- Java 17 and the Android SDK (android-36, build-tools 36, NDK).
- `ANDROID_HOME` exported. It is not in the environment on this machine.
- `NFC_TAGS_TAP_ORIGIN` set to **the origin the stickers were written with** —
  the whole thing, scheme included: `PUBLIC_URL` from `apps/api/.env`, without a
  path. It becomes the `NDEF_DISCOVERED` intent filter, and if it does not match,
  Android hands the URL to the browser and no tap ever reaches the app.

  **The scheme is the trap.** An intent filter matches it exactly, the design
  document says `https`, and a laptop on a LAN serves plain `http` on some port.
  Whatever is on the chip is what has to go here. The plugin derives scheme, host
  and port from this one value so the three cannot drift apart. It stays in the
  environment because a network address is not source.
- **On Windows, `NFC_TAGS_CXX_DIR` set to a very short absolute path** —
  `C:/cxx` works. Without it the build fails inside `ninja` with a message about
  `CMAKE_OBJECT_PATH_MAX`.

  Worth understanding rather than pasting: `expo-modules-core` compiles C++ from
  inside pnpm's virtual store, and CMake mangles each source file's absolute path
  into its object file's *name*. The two together land around 390 characters
  against a limit of 250. Shortening the repository path saves about 64, and
  flattening `node_modules` about 145 — neither is enough alone, and flattening
  would also cost the guarantee that `pnpm build` catches an undeclared
  dependency. Moving the staging directory saves around 170, which is why that is
  the lever the plugin pulls. It has to be genuinely short: `%LOCALAPPDATA%` is
  already too long to fit.

## Build both artifacts

Both, not one: a dev client initialises `expo-dev-launcher` and `expo-dev-menu`
from `Application.onCreate` and a release build does not, so measuring only the
dev client returns a verdict against an app that will never be installed.

```bash
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
export NFC_TAGS_TAP_ORIGIN=<the PUBLIC_URL origin>
export NFC_TAGS_CXX_DIR=C:/cxx              # Windows only, see above

pnpm --filter @nfc-tags/mobile prebuild     # regenerates android/ from the plugin
cd apps/mobile/android
./gradlew assembleDebug                     # dev client — measures high
./gradlew assembleRelease                   # what would actually ship
```

The generated project builds native code for four ABIs. A phone needs one, and
saying so cuts the build time considerably:

```bash
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
```

The APKs land in `android/app/build/outputs/apk/{debug,release}/`. Re-run
`prebuild` after changing the origin or the process branch: `android/` is generated
output, and everything the native side needs lives in `android-src/` plus
[plugins/withTapHarness.js](plugins/withTapHarness.js).

Both artifacts share one `applicationId`, so installing one replaces the other.

```bash
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

## The protocol

**Warm first.** It is the control, and it says how much of the budget is even
available before Expo is judged. `Application.onCreate` does not run on a warm
launch, so that number can neither condemn nor excuse Expo.

```bash
adb shell am start -n dev.nfctags.mobile/.MainActivity   # bring the process up
# tap a sticker, five times
```

**Then cold.** Force-stop before every single tap, or the run is warm and looks
wonderful.

```bash
adb shell am force-stop dev.nfctags.mobile
# tap a sticker — once
# repeat five times
```

Five of each, because the median of five ignores the one cold start that hit a
busy CPU. Force-stopping does not delete anything: the samples survive.

## Reading the numbers

**On the phone.** Open the app. The screen shows every sample, the medians per
group, and which stage each millisecond went to. On the release build it just
opens. On the dev client it needs the bundler running
(`pnpm --filter @nfc-tags/mobile start`), which is fine — by then the tap
measurements are already on disk.

**Over the cable.** Every sample is also a logcat line, which is the only way to
read a release build's numbers without opening it:

```bash
adb logcat -d -s TapMetrics
```

## The perceived total, which the app cannot see

The NFC intent carries no timestamp, so `t0` has to come from outside the
process. Clear the log, tap, then read:

```bash
adb logcat -c
# tap
adb logcat -d -v threadtime -s NfcService NfcDispatcher ActivityTaskManager TapMetrics TapActivity
```

The dispatch line from `NfcService`/`NfcDispatcher` is the moment Android decided
where the tag goes; `ActivityTaskManager`'s `START u0` is the activity launching.
Perceived total = dispatch line → the toast appearing. The gap between the
dispatch line and the process start is Android reading the chip, and no choice of
stack changes it. **If that gap alone eats the budget, the conclusion is not "Expo
failed" — it is that an instant tap is not reachable on this phone, and what gets
revisited is the promise, not the stack.**

## Without hardware

The emulator has no NFC, so the tag dispatch itself cannot be tested there. The
intent can:

```bash
adb shell am start -a android.nfc.action.NDEF_DISCOVERED \
  -d "$NFC_TAGS_TAP_ORIGIN/t/<some tag id>"
```

That proves the harness works end to end — filter matches, spool written, toast
shown, sample recorded. It proves **nothing** about latency: it skips the chip
read and the dispatch, which is exactly the part only hardware can show.

## The other branch

If the cold number is bad, the next step is not a rewrite. It is a flag:

```bash
NFC_TAGS_TAP_PROCESS=isolated pnpm --filter @nfc-tags/mobile prebuild
```

That declares `TapActivity` with `android:process=":tap"` and makes
`InstrumentedApplication.onCreate` return before initialising anything, so the tap
runs in a bare Android process — no SoLoader, no React host, no Expo modules, and
no startup `ContentProvider`s either, because Android only instantiates those in
the default process. The samples record which branch produced them.

## What this number under-measures

The 109 ms was taken before `react-native-nfc-manager` was added. The cold release
build was measured again on 2026-08-23, on the same phone: 91 ms from process start
to the confirmation, 30 ms of it in `Application.onCreate`. Every native dependency
can bring another startup `ContentProvider`, so a result that is comfortably inside
budget today can drift out of it later. Measure again after adding one.

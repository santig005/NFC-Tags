import type { ExpoConfig } from 'expo/config';

/**
 * The origin written into the stickers — scheme, host and port, not just the
 * host. It has to equal the API's `PUBLIC_URL` origin, or Android hands the URL
 * to the browser and no tap ever reaches this app.
 *
 * The scheme is part of it because an intent filter matches it exactly, and a
 * laptop on a LAN serves plain `http` while the design describes `https`. Taking
 * it from the environment keeps a network address out of the repository, and
 * keeps this honest about which of the two is actually written on the chip.
 */
const tapOrigins = (process.env.NFC_TAGS_TAP_ORIGIN ?? 'https://example.invalid')
  .split(',')
  .map((origin: string) => origin.trim())
  .filter((origin: string) => origin !== '');

/**
 * The one the app writes onto a new sticker, when nothing has been chosen in
 * Settings. The others are kept matched so the chips already written go on
 * dispatching — adopting a domain must never orphan a sticker on a bottle.
 */
const primaryTapOrigin = tapOrigins[0] as string;

/**
 * Which of the two startup branches to build.
 *
 * `shared` is the plan of record: the tap runs in the app's default process and
 * pays whatever Expo's `Application` costs. `isolated` declares the activity
 * with `android:process=":tap"` and returns from `onCreate` before initialising
 * Expo, so the tap runs in a bare Android process that also never instantiates
 * the startup `ContentProvider`s.
 *
 * It is a flag rather than a rewrite so that the measurement can settle it: if
 * the shared number is bad, the other branch is one rebuild away.
 */
const isolatedTapProcess = process.env.NFC_TAGS_TAP_PROCESS === 'isolated';

const config: ExpoConfig = {
  name: 'NFC Tags',
  slug: 'nfc-tags',
  version: '0.1.0',
  /**
   * Both, rather than portrait alone.
   *
   * The tracker grid is the reason. Everything else in the app is a column of
   * cards and gains nothing from a wide screen, but a grid is two axes, and
   * which axis is which is decided by the shape of the glass: portrait puts the
   * dates down the side, landscape puts them across the top the way the paper
   * tracker this copies does. Locking the app portrait meant the second layout
   * could not exist.
   *
   * Safe because `MainActivity` already declares `orientation|screenSize|
   * screenLayout|smallestScreenSize` in `configChanges`, so a rotation is a
   * relayout rather than a destroy and recreate. Without that this would remount
   * the whole app every time the phone turned — the `remount` cause in
   * `navigation.ts`, which exists because that failure is invisible from the
   * outside.
   */
  orientation: 'default',
  // No `userInterfaceStyle`: it needs `expo-system-ui`, and every extra module is
  // more work in `Application.onCreate` — which is the thing being measured.
  android: {
    // Placeholder namespace: change it before any store submission.
    package: 'dev.nfctags.mobile',
    // The tap's confirmation. `VIBRATE` is granted at install; `POST_NOTIFICATIONS`
    // has to be asked for at runtime on API 33+, which the app does when it opens
    // — `TapActivity` is invisible and finishes too fast to ask anyone anything.
    permissions: ['android.permission.VIBRATE', 'android.permission.POST_NOTIFICATIONS'],
  },
  plugins: [
    'expo-sqlite',
    'expo-background-task',
    ['./plugins/withTapHarness', { origins: tapOrigins, isolatedProcess: isolatedTapProcess }],
    // Reading and writing chips from the Stickers screen. Its own plugin adds
    // `android.permission.NFC`; everything else about the format is ours.
    'react-native-nfc-manager',
    // Answers two open architecture questions on real hardware. Remove this line
    // and `android-src/*Spike*.kt` once they are settled either way.
    './plugins/withSpikes',
  ],
  /**
   * Carried into the bundle so the app can check a chip against what *this
   * build* actually answers to.
   *
   * Without it the verification is circular: the app would write a sticker using
   * the origin typed into Settings and then confirm the sticker carries the
   * origin typed into Settings, which is true of a chip that no intent filter
   * will ever match. The manifest and the reader have to be reading the same
   * list, and this is that list.
   */
  extra: { tapOrigin: primaryTapOrigin, tapOrigins, isolatedTapProcess },
};

export default config;

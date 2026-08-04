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
const tapOrigin = process.env.NFC_TAGS_TAP_ORIGIN ?? 'https://example.invalid';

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
  orientation: 'portrait',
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
    ['./plugins/withTapHarness', { origin: tapOrigin, isolatedProcess: isolatedTapProcess }],
    // Answers two open architecture questions on real hardware. Remove this line
    // and `android-src/*Spike*.kt` once they are settled either way.
    './plugins/withSpikes',
  ],
  extra: { tapOrigin, isolatedTapProcess },
};

export default config;

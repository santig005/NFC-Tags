import type { ExpoConfig } from 'expo/config';

/**
 * The host written into the stickers. It has to match the `PUBLIC_URL` the tags
 * were written with, or Android hands the URL to the browser and no tap ever
 * reaches this app.
 *
 * It comes from the environment because a LAN address is deployment detail, not
 * source: the repository stays free of anyone's network.
 */
const tapHost = process.env.NFC_TAGS_TAP_HOST ?? 'example.invalid';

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
  },
  plugins: [['./plugins/withTapHarness', { host: tapHost, isolatedProcess: isolatedTapProcess }]],
  extra: { tapHost, isolatedTapProcess },
};

export default config;

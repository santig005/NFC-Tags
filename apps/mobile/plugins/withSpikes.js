const {
  withAndroidManifest,
  withAppBuildGradle,
  withMainApplication,
  withProjectBuildGradle,
} = require('expo/config-plugins');

/**
 * Wires the two native spikes into the generated Android project.
 *
 * Deliberately a separate plugin from `withTapHarness`: these answer questions
 * about an architecture that has not been decided yet. If the answer is "keep
 * the server", removing all of this is one line in `app.config.ts` and three
 * files in `android-src/` — nothing in the tap path knows they existed.
 *
 * What it adds:
 *  - the alarm and boot permissions, plus the three receivers behind spike 2;
 *  - the Health Connect dependency, permissions and activity behind spike 3.
 *
 * @param {import('@expo/config-types').ExpoConfig} config
 */
function withSpikes(config) {
  let next = withMinSdkForHealthConnect(config);
  next = withSpikeDependencies(next);
  next = withSpikeManifest(next);
  next = withHealthConnectPackage(next);
  return next;
}

/**
 * Registers `HealthConnectPackage` with React Native.
 *
 * By patching the generated `MainApplication.kt`, which is the same technique
 * every other native edit here uses and for the same reason: that file is build
 * output, and its package list is a `by lazy` on the base class, so
 * `InstrumentedApplication` cannot append to it without re-declaring the whole
 * React host — the one thing that subclass exists to avoid re-declaring.
 *
 * The anchor is Expo's own placeholder comment, which is there precisely for
 * this. Failing loudly when it moves is deliberate: silently not registering the
 * package would show up as `NativeModules.NfcTagsHealth` being undefined at
 * runtime, on a device, hours later.
 */
function withHealthConnectPackage(config) {
  const anchor = '// add(MyReactNativePackage())';
  const line = 'add(HealthConnectPackage())';

  return withMainApplication(config, (cfg) => {
    if (cfg.modResults.contents.includes(line)) return cfg;

    if (!cfg.modResults.contents.includes(anchor)) {
      throw new Error(
        `[withSpikes] could not find the package-list anchor in MainApplication.kt. ` +
          `Health Connect would build and then be missing at runtime.`,
      );
    }

    cfg.modResults.contents = cfg.modResults.contents.replace(
      anchor,
      `${anchor}
          // Added by plugins/withSpikes.js.
          ${line}`,
    );

    return cfg;
  });
}

/**
 * Health Connect declares `minSdk 26`, and Expo's template starts at 24.
 *
 * This is a real consequence of the integration rather than a build detail:
 * adopting it makes Android 8.0 the app's floor. In practice that costs nothing
 * — Health Connect does not exist below 26 anyway, so the devices being dropped
 * are ones the feature could never have worked on — but it is a decision, so it
 * is written down rather than buried in a merge failure.
 *
 * It has to be set *before* `apply plugin: "expo-root-project"`, not after.
 * That plugin uses `setIfNotExist`, so it defers to a value that is already
 * there and ignores one assigned later — appending to the end of the file reads
 * as though it works, resolves to 26 when queried, and still merges the manifest
 * at 24.
 */
function withMinSdkForHealthConnect(config) {
  const marker = 'minSdkVersion for Health Connect';
  const anchor = 'apply plugin: "expo-root-project"';

  return withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.contents.includes(marker)) return cfg;

    if (!cfg.modResults.contents.includes(anchor)) {
      throw new Error(`[withSpikes] could not find ${anchor} in the root build.gradle.`);
    }

    cfg.modResults.contents = cfg.modResults.contents.replace(
      anchor,
      `// ${marker} (plugins/withSpikes.js). Set before the plugin below, which
// only fills the value in when nothing has claimed it yet.
ext.minSdkVersion = 26

${anchor}`,
    );

    return cfg;
  });
}

/** The Health Connect client, and the coroutines its suspend API needs. */
function withSpikeDependencies(config) {
  const marker = 'androidx.health.connect:connect-client';

  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.contents.includes(marker)) return cfg;

    if (!/^dependencies\s*\{/m.test(cfg.modResults.contents)) {
      throw new Error('[withSpikes] could not find the dependencies block in app/build.gradle.');
    }

    cfg.modResults.contents = cfg.modResults.contents.replace(
      /^dependencies\s*\{/m,
      `dependencies {
    // Added by plugins/withSpikes.js. Health Connect is an on-device datastore
    // reached over binder — there is no server-side API, which is the whole
    // reason the spike exists.
    implementation("${marker}:1.1.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")`,
    );

    return cfg;
  });
}

function withSpikeManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    const application = manifest.application?.[0];
    if (!application) {
      throw new Error('[withSpikes] no <application> in the manifest.');
    }

    addPermissions(manifest, [
      // Spike 2. Exact alarms are denied by default from Android 14, so the run
      // reports what it was actually granted rather than assuming.
      'android.permission.SCHEDULE_EXACT_ALARM',
      // An alarm does not survive a reboot; this is what lets it be re-registered.
      'android.permission.RECEIVE_BOOT_COMPLETED',
      // Spike 3.
      'android.permission.health.WRITE_HYDRATION',
      'android.permission.health.READ_HYDRATION',
      // Spike 4 asks whether anything on this phone writes sleep at all, which
      // decides whether a habit fed by a watch is a feature or a wish. Read
      // only, and deliberately without `WRITE_SLEEP`: nothing here may alter a
      // sleep history, so the permission to do it is not requested.
      'android.permission.health.READ_SLEEP',
    ]);

    application.receiver = (application.receiver ?? []).filter(
      (entry) => !String(entry.$?.['android:name'] ?? '').startsWith('.Reminder'),
    );

    application.receiver.push(
      // Only AlarmManager sends this, so nothing outside the app may.
      { $: { 'android:name': '.ReminderFireReceiver', 'android:exported': 'false' } },
      {
        $: { 'android:name': '.ReminderBootReceiver', 'android:exported': 'true' },
        'intent-filter': [
          {
            action: [
              { $: { 'android:name': 'android.intent.action.BOOT_COMPLETED' } },
              // An app update clears alarms too, and is far easier to trigger
              // than a reboot when checking the re-registration path works.
              { $: { 'android:name': 'android.intent.action.MY_PACKAGE_REPLACED' } },
            ],
          },
        ],
      },
      {
        // Exported so `adb` can drive the run without launching the app —
        // launching it is what would invalidate the measurement. The receiver
        // itself ignores everything unless the build is debuggable.
        $: { 'android:name': '.ReminderCommandReceiver', 'android:exported': 'true' },
        'intent-filter': [
          {
            action: [
              { $: { 'android:name': 'dev.nfctags.spike.REMINDER_SCHEDULE' } },
              { $: { 'android:name': 'dev.nfctags.spike.REMINDER_CLEAR' } },
            ],
          },
        ],
      },
    );

    const spikeActivities = ['.HealthSpikeActivity', '.SleepProbeActivity'];

    application.activity = (application.activity ?? []).filter(
      (entry) => !spikeActivities.includes(String(entry.$?.['android:name'] ?? '')),
    );

    for (const name of spikeActivities) {
      application.activity.push({
        $: {
          'android:name': name,
          'android:exported': 'true',
          'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
          'android:excludeFromRecents': 'true',
        },
      });
    }

    // Health Connect requires an entry point that explains why the app wants
    // health data. Without it the permission sheet can refuse to appear at all.
    application['activity-alias'] = (application['activity-alias'] ?? []).filter(
      (entry) => entry.$?.['android:name'] !== 'ViewPermissionUsageActivity',
    );

    application['activity-alias'].push({
      $: {
        'android:name': 'ViewPermissionUsageActivity',
        'android:targetActivity': '.MainActivity',
        'android:exported': 'true',
        'android:permission': 'android.permission.START_VIEW_PERMISSION_USAGE',
      },
      'intent-filter': [
        {
          action: [{ $: { 'android:name': 'android.intent.action.VIEW_PERMISSION_USAGE' } }],
          category: [{ $: { 'android:name': 'android.intent.category.HEALTH_PERMISSIONS' } }],
        },
      ],
    });

    return cfg;
  });
}

function addPermissions(manifest, names) {
  manifest['uses-permission'] = manifest['uses-permission'] ?? [];
  for (const name of names) {
    const already = manifest['uses-permission'].some((entry) => entry.$?.['android:name'] === name);
    if (!already) manifest['uses-permission'].push({ $: { 'android:name': name } });
  }
}

module.exports = withSpikes;

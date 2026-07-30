const fs = require('node:fs');
const path = require('node:path');

const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
  withProjectBuildGradle,
} = require('expo/config-plugins');

/**
 * Wires the native half of the tap into the generated Android project.
 *
 * Three edits, and the reason they are a plugin rather than a committed
 * `android/` directory: everything the harness needs lives in `android-src/`,
 * which `expo prebuild` cannot overwrite, so regenerating the project never
 * loses the tap path.
 *
 * 1. `MainApplication` becomes `open`, so the instrumentation can subclass it
 *    instead of being injected into generated code. One word is a far smaller
 *    thing to keep working across SDK upgrades than a set of anchors in a file
 *    Expo owns.
 * 2. The Kotlin sources are copied into the app package, with their `package`
 *    line rewritten to match whatever `android.package` is configured.
 * 3. The manifest points `<application>` at the subclass and gains `TapActivity`
 *    on an `NDEF_DISCOVERED` filter for the configured host.
 *
 * @param {import('@expo/config-types').ExpoConfig} config
 * @param {{ origin: string, isolatedProcess?: boolean }} options
 */
function withTapHarness(config, options) {
  const target = parseOrigin(options?.origin);

  if (target.host === 'example.invalid') {
    console.warn(
      '[withTapHarness] NFC_TAGS_TAP_ORIGIN is not set, so the intent filter will ' +
        'match "https://example.invalid" and no real sticker will reach the app. Set ' +
        "it to the API's PUBLIC_URL origin — the same one written on the chips.",
    );
  }

  let next = withOpenMainApplication(config);
  next = withKotlinSources(next);
  next = withTapActivityManifest(next, { target, isolatedProcess: !!options?.isolatedProcess });
  next = withShortNativeBuildPath(next);
  return next;
}

/**
 * An intent filter matches scheme, host and port separately, and the scheme
 * exactly — so this cannot be reduced to a hostname. A laptop on a LAN serves
 * plain `http` on a non-standard port while the design document describes
 * `https`; what has to be matched is whatever is actually on the chip.
 *
 * The port is only declared when the origin names one. Omitted, Android matches
 * any port, which would let the app claim URLs it has no business with.
 */
function parseOrigin(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(
      `[withTapHarness] NFC_TAGS_TAP_ORIGIN is not a URL: ${JSON.stringify(origin)}. ` +
        'Expected something like http://192.168.1.10:8787 or https://tags.example.com.',
    );
  }

  return {
    scheme: url.protocol.replace(/:$/, ''),
    host: url.hostname,
    port: url.port || undefined,
  };
}

/**
 * Moves CMake's staging directory, when asked to, because on Windows the default
 * one cannot be built from.
 *
 * `expo-modules-core` compiles C++ from inside pnpm's virtual store, and CMake
 * mangles each source's absolute path into its object file's name. Under a
 * workspace path of any normal depth that lands near 390 characters against a
 * limit of 250, and the build fails in `ninja` rather than anywhere legible.
 *
 * Neither shortening the repository path nor flattening `node_modules` saves
 * enough on its own — this does, because the staging directory is most of the
 * length. There is no sane default: the replacement has to be short enough to
 * matter, so it is opt-in through `NFC_TAGS_CXX_DIR` rather than guessed at.
 */
function withShortNativeBuildPath(config) {
  const directory = process.env.NFC_TAGS_CXX_DIR;
  if (!directory) return config;

  const marker = 'buildStagingDirectory';

  return withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.contents.includes(marker)) return cfg;

    // Only library modules need it. The app's own native build sits at a short
    // path already, being inside the generated project rather than in the store.
    cfg.modResults.contents += `
// Added by plugins/withTapHarness.js because NFC_TAGS_CXX_DIR is set. See the
// plugin for why the default path cannot be built from on Windows.
subprojects { subproject ->
  subproject.plugins.withId('com.android.library') {
    subproject.android {
      externalNativeBuild {
        cmake {
          ${marker} = file("${directory.split('\\').join('/')}/\${subproject.name}")
        }
      }
    }
  }
}
`;
    return cfg;
  });
}

/** Kotlin classes are final by default, so the generated class has to be opened. */
function withOpenMainApplication(config) {
  return withMainApplication(config, (cfg) => {
    if (cfg.modResults.language !== 'kt') {
      throw new Error(
        `[withTapHarness] expected a Kotlin MainApplication, found ${cfg.modResults.language}. ` +
          'The instrumentation subclasses it, so this needs revisiting.',
      );
    }

    const contents = cfg.modResults.contents;
    if (/\bopen class MainApplication\b/.test(contents)) return cfg;

    if (!/\bclass MainApplication\b/.test(contents)) {
      throw new Error('[withTapHarness] could not find "class MainApplication" to open.');
    }

    cfg.modResults.contents = contents.replace(
      /\bclass MainApplication\b/,
      'open class MainApplication',
    );
    return cfg;
  });
}

/** Copies `android-src/*.kt` into the generated app package. */
function withKotlinSources(config) {
  return withDangerousMod(config, [
    'android',
    async (cfg) => {
      const androidPackage = cfg.android?.package;
      if (!androidPackage) {
        throw new Error('[withTapHarness] android.package must be set.');
      }

      const source = path.join(cfg.modRequest.projectRoot, 'android-src');
      const destination = path.join(
        cfg.modRequest.platformProjectRoot,
        'app/src/main/java',
        androidPackage.split('.').join('/'),
      );

      await fs.promises.mkdir(destination, { recursive: true });

      for (const name of await fs.promises.readdir(source)) {
        if (!name.endsWith('.kt')) continue;

        const original = await fs.promises.readFile(path.join(source, name), 'utf8');
        // The sources are written against a placeholder package so they stay
        // readable on their own; the real one is whatever the config says.
        const rewritten = original.replace(/^package .*$/m, `package ${androidPackage}`);
        await fs.promises.writeFile(path.join(destination, name), rewritten);
      }

      return cfg;
    },
  ]);
}

function withTapActivityManifest(config, { target, isolatedProcess }) {
  return withAndroidManifest(config, (cfg) => {
    const application = cfg.modResults.manifest.application?.[0];
    if (!application) {
      throw new Error('[withTapHarness] no <application> in the manifest.');
    }

    application.$['android:name'] = '.InstrumentedApplication';

    // Rewritten from scratch every prebuild, so toggling the process branch
    // never leaves the previous variant behind.
    application.activity = (application.activity ?? []).filter(
      (activity) => activity.$?.['android:name'] !== '.TapActivity',
    );

    application.activity.push({
      $: {
        'android:name': '.TapActivity',
        // Launched by the OS on a tag dispatch, so it has to be exported.
        'android:exported': 'true',
        'android:launchMode': 'singleTask',
        // An empty affinity keeps an invisible activity out of the app's task,
        // and `noHistory` keeps it out of the back stack it never belonged in.
        'android:taskAffinity': '',
        'android:excludeFromRecents': 'true',
        'android:noHistory': 'true',
        // A framework theme: nothing is drawn, so nothing needs a resource.
        'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
        ...(isolatedProcess ? { 'android:process': ':tap' } : {}),
      },
      'intent-filter': [
        {
          action: [{ $: { 'android:name': 'android.nfc.action.NDEF_DISCOVERED' } }],
          category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
          data: [
            {
              $: {
                'android:scheme': target.scheme,
                'android:host': target.host,
                ...(target.port ? { 'android:port': target.port } : {}),
                'android:pathPrefix': '/t/',
              },
            },
          ],
        },
      ],
    });

    return cfg;
  });
}

module.exports = withTapHarness;

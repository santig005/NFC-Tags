package dev.nfctags.mobile

import android.content.Context

/**
 * The `Application` the manifest points at, and the only place the two startup
 * branches differ.
 *
 * It exists as a subclass rather than as edits inside the generated
 * `MainApplication` so that `expo prebuild` can regenerate the project without
 * losing any of this. The config plugin only has to make one word (`open`)
 * survive an SDK upgrade.
 */
class InstrumentedApplication : MainApplication() {
  override fun attachBaseContext(base: Context) {
    // The earliest point this app controls. Everything between the process start
    // and here is class loading and the framework building the Application.
    StartupMarks.recordProcessStart()
    StartupMarks.attachBaseContext = StartupMarks.nowMs()
    super.attachBaseContext(base)
  }

  override fun onCreate() {
    // Android instantiates the startup ContentProviders between attachBaseContext
    // and here, so the gap between those two marks is a cost no guard below can
    // avoid — only a separate process can.
    StartupMarks.applicationOnCreateEntry = StartupMarks.nowMs()

    if (TapProcess.isIsolatedTapProcess()) {
      // Deliberately does not call super.onCreate(): that is where Expo, React
      // Native and SoLoader initialise, and this process exists only to write a
      // file and finish. There is no way to skip one level of super in Kotlin, so
      // Application.onCreate is skipped too — its framework implementation is
      // empty, which is what makes that safe.
      StartupMarks.applicationOnCreateExit = StartupMarks.nowMs()
      return
    }

    super.onCreate()
    StartupMarks.applicationOnCreateExit = StartupMarks.nowMs()
  }
}

package dev.nfctags.mobile

import android.app.Application
import android.os.Build
import java.io.File

/**
 * Which process this code is running in.
 *
 * Android gives every process its own `Application` instance, so a component
 * declared with `android:process` runs through the same `Application` class in a
 * second process. Telling the two apart is what lets the tap process return from
 * `onCreate` before any of Expo or React Native is initialised.
 */
object TapProcess {
  /** Matches the `android:process=":tap"` the config plugin writes. */
  private const val SUFFIX = ":tap"

  fun currentName(): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      Application.getProcessName()?.let { return it }
    }

    // Below API 28 there is no framework accessor that does not need a context
    // or a running ActivityManager, and this file is readable before either
    // exists. The process name is NUL-terminated, so everything from the first
    // non-printable byte onwards is padding.
    return runCatching {
      File("/proc/self/cmdline").readText().takeWhile { it.code > 32 }
    }.getOrDefault("")
  }

  fun isIsolatedTapProcess(): Boolean = currentName().endsWith(SUFFIX)
}

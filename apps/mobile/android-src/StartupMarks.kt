package dev.nfctags.mobile

import android.os.Process
import android.os.SystemClock

/**
 * Startup timestamps for the tap-latency experiment.
 *
 * Every value is a `SystemClock.elapsedRealtime()` reading in milliseconds, on
 * the same clock as `Process.getStartElapsedRealtime()`, so the two can be
 * subtracted. `UNSET` means the mark was never reached, which is itself a
 * finding: it says the code that should have recorded it never ran in this
 * process.
 *
 * These are per-process statics, and that is the point rather than an accident.
 * In the isolated-process branch the marks belong to the bare process that
 * handled the tap, not to the one running React Native, so the numbers describe
 * the path the tap actually took.
 */
object StartupMarks {
  const val UNSET = -1L

  @Volatile
  var processStart: Long = UNSET
    private set

  @Volatile
  var attachBaseContext: Long = UNSET

  @Volatile
  var applicationOnCreateEntry: Long = UNSET

  @Volatile
  var applicationOnCreateExit: Long = UNSET

  /**
   * Idempotent, and called from both the `Application` and the activity: if the
   * manifest ever stops pointing at [InstrumentedApplication], the process start
   * is still real and the missing application marks make the mistake visible.
   */
  fun recordProcessStart() {
    if (processStart == UNSET) processStart = Process.getStartElapsedRealtime()
  }

  fun nowMs(): Long = SystemClock.elapsedRealtime()
}

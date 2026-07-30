package dev.nfctags.mobile

import android.content.Context
import android.os.Build
import android.util.Log
import java.io.File
import org.json.JSONObject

/**
 * The stopwatch. Harness only — none of this belongs in the shipped app.
 *
 * It is written to its own directory rather than into the spool so that deleting
 * the experiment cannot change the format of a real tap, and so JS can ingest
 * the spool without learning to skip measurement records.
 *
 * Every mark is a millisecond reading of the same monotonic clock. Deltas are
 * left to the reader on purpose: the writer's job is to not lie about when things
 * happened, and arithmetic in the critical path would be the writer lying about
 * how long it took.
 */
object TapMetrics {
  const val DIRECTORY = "metrics"

  private const val TAG = "TapMetrics"
  private const val SCHEMA = 1

  data class Sample(
    val clientEventId: String,
    val tagId: String?,
    val tapActivityOnCreate: Long,
    val tapIdGenerated: Long,
    val spoolWritten: Long,
    val toastRequested: Long,
    val finishCalled: Long,
    val failure: String?,
  )

  fun directory(context: Context): File = File(context.filesDir, DIRECTORY)

  /**
   * Called after `finish()`, which is the whole point: the harness must not
   * appear inside the window it is measuring.
   */
  fun write(context: Context, sample: Sample) {
    val marks =
      JSONObject()
        .put("process_start", StartupMarks.processStart)
        .put("attach_base_context", StartupMarks.attachBaseContext)
        .put("application_on_create_entry", StartupMarks.applicationOnCreateEntry)
        .put("application_on_create_exit", StartupMarks.applicationOnCreateExit)
        .put("tap_activity_on_create", sample.tapActivityOnCreate)
        .put("tap_id_generated", sample.tapIdGenerated)
        .put("spool_written", sample.spoolWritten)
        .put("toast_requested", sample.toastRequested)
        .put("finish_called", sample.finishCalled)

    val record =
      JSONObject()
        .put("schema", SCHEMA)
        .put("recorded_at", System.currentTimeMillis())
        .put("client_event_id", sample.clientEventId)
        .put("tag_id", sample.tagId ?: JSONObject.NULL)
        .put("process_name", TapProcess.currentName())
        .put("isolated_process", TapProcess.isIsolatedTapProcess())
        .put("debuggable", BuildConfig.DEBUG)
        .put("device", Build.MANUFACTURER + " " + Build.MODEL)
        .put("android_sdk", Build.VERSION.SDK_INT)
        .put("failure", sample.failure ?: JSONObject.NULL)
        .put("marks", marks)

    val serialised = record.toString()

    // Logcat as well as a file: on a release build there is no `run-as`, and a
    // dev client cannot open its own UI without a bundler running.
    Log.i(TAG, serialised)

    runCatching {
      val directory = directory(context)
      if (directory.exists() || directory.mkdirs()) {
        File(directory, sample.clientEventId + ".json").writeText(serialised)
      }
    }
      .onFailure { Log.e(TAG, "could not persist the sample", it) }
  }
}

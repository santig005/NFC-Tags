package dev.nfctags.mobile

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Where a spike writes what it saw.
 *
 * Both spikes have to be readable without opening the app, because opening the
 * app is exactly what changes the state they measure — a reminder is being
 * tested against a dead process, and a launch resurrects it. So everything goes
 * to a file under `filesDir`, reachable with `adb shell run-as`, and to logcat
 * for a live run.
 */
object SpikeLog {
  fun append(context: Context, file: String, tag: String, line: String) {
    val entry = "${stamp(System.currentTimeMillis())} $line"
    Log.i(tag, entry)
    try {
      File(context.filesDir, file).appendText("$entry\n")
    } catch (cause: Exception) {
      Log.w(tag, "could not append to $file", cause)
    }
  }

  fun clear(context: Context, file: String) {
    File(context.filesDir, file).delete()
  }

  fun stamp(at: Long): String =
    SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(Date(at))
}

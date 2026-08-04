package dev.nfctags.mobile

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Build
import android.util.Log

/**
 * Spike: can this phone promise a reminder with no server involved?
 *
 * The architecture note says only something awake outside the phone can cause a
 * notification while the app is dead. That is true of *the app*, and false of
 * *the phone*: an alarm lives in the system's `AlarmManagerService`, not in this
 * process, so it survives the process being reaped exactly the way a clock app's
 * does. The question is not whether it fires but under what conditions, and at
 * what cost in permissions.
 *
 * Three modes are scheduled rather than one, because the interesting number is
 * the gap between them:
 *
 *  - `setAlarmClock` — the most privileged. Never deferred, ignores Doze, and
 *    puts an alarm icon in the status bar. What a clock app gets.
 *  - `setExactAndAllowWhileIdle` — exact and Doze-penetrating, but needs
 *    `SCHEDULE_EXACT_ALARM`, which is denied by default since Android 14.
 *  - `setAndAllowWhileIdle` — inexact. No permission at all. This is the
 *    fallback, so its drift is the honest cost of not asking for anything.
 *
 * Three facts about `AlarmManager` that decide whether this is viable, and that
 * the run is designed to expose rather than assume:
 *
 *  1. Alarms **do** survive process death. That is the whole point.
 *  2. Alarms **do not** survive a reboot. They have to be re-registered from a
 *     `BOOT_COMPLETED` receiver, which is what [ReminderBootReceiver] is for.
 *  3. Alarms **do not** survive a force-stop, and cannot be made to. Force-stop
 *     is the user saying "stop"; Android honours it and the app receives nothing
 *     until it is launched again. Worth stating plainly, because it is the usual
 *     reason people conclude local reminders are unreliable when what they
 *     actually did was force-stop the app.
 *
 * Everything is written to a log file and to logcat, so the run can be read back
 * with `adb shell run-as` without opening the app — opening the app would itself
 * change what is being measured.
 */
object ReminderSpike {
  /**
   * Not derived from the package name on purpose: the plugin rewrites the
   * `package` line per build, and an action that moved with it would silently
   * stop matching alarms already registered by a previous install.
   */
  const val ACTION_FIRE = "dev.nfctags.spike.REMINDER_FIRE"
  const val ACTION_SCHEDULE = "dev.nfctags.spike.REMINDER_SCHEDULE"
  const val ACTION_CLEAR = "dev.nfctags.spike.REMINDER_CLEAR"

  const val EXTRA_DELAY_SECONDS = "delay_seconds"
  const val EXTRA_MODE = "mode"
  const val EXTRA_AT = "at"
  const val EXTRA_LABEL = "label"

  const val MODE_ALARM_CLOCK = "alarm_clock"
  const val MODE_EXACT = "exact"
  const val MODE_INEXACT = "inexact"

  private const val PREFS = "reminder-spike"
  private const val KEY_PENDING = "pending"
  private const val LOG_FILE = "spike-reminders.log"

  private const val CHANNEL_ID = "reminder.spike"
  private const val TAG = "ReminderSpike"

  /**
   * Schedules one alarm in each mode, so a single run yields a comparison
   * instead of a single data point.
   */
  fun scheduleAll(context: Context, delaySeconds: Long) {
    val at = System.currentTimeMillis() + delaySeconds * 1000L
    for (mode in listOf(MODE_ALARM_CLOCK, MODE_EXACT, MODE_INEXACT)) {
      schedule(context, at, mode)
    }
    record(
      context,
      "scheduled all three modes for +${delaySeconds}s (${stamp(at)}) · " +
        "canScheduleExactAlarms=${canScheduleExact(context)}",
    )
  }

  fun schedule(context: Context, at: Long, mode: String) {
    val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
    val pendingIntent = fireIntent(context, mode)

    try {
      when {
        mode == MODE_ALARM_CLOCK ->
          manager.setAlarmClock(AlarmManager.AlarmClockInfo(at, pendingIntent), pendingIntent)

        // Falling back rather than throwing is the realistic behaviour: an app
        // denied the permission still has to remind somebody.
        mode == MODE_EXACT && canScheduleExact(context) ->
          manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pendingIntent)

        mode == MODE_EXACT ->
          manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pendingIntent).also {
            record(context, "exact denied, fell back to inexact")
          }

        else -> manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pendingIntent)
      }
      remember(context, at, mode)
    } catch (cause: Exception) {
      record(context, "FAILED to schedule $mode: ${cause.message}")
    }
  }

  /** What [ReminderBootReceiver] replays. A reboot clears the system's copy. */
  fun rescheduleSurvivors(context: Context, cause: String) {
    val now = System.currentTimeMillis()
    val survivors = pending(context).filter { it.second > now }
    record(context, "$cause · re-registering ${survivors.size} future alarm(s)")
    clearPending(context)
    for ((mode, at) in survivors) schedule(context, at, mode)
  }

  fun onFired(context: Context, mode: String) {
    val expected = pending(context).firstOrNull { it.first == mode }?.second
    val drift = if (expected == null) null else System.currentTimeMillis() - expected
    record(
      context,
      "FIRED $mode · drift=${drift?.let { "${it}ms" } ?: "unknown"} · " +
        "idle=${isDeviceIdle(context)}",
    )
    forget(context, mode)
    notify(context, mode, drift)
  }

  // ---- persistence ---------------------------------------------------------
  //
  // SharedPreferences rather than the spool's file-per-item: nothing here is on
  // the tap's critical path, and the list is read whole on every boot anyway.

  /** Pairs of mode to scheduled instant. */
  fun pending(context: Context): List<Pair<String, Long>> =
    context
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getString(KEY_PENDING, "")
      .orEmpty()
      .split("\n")
      .filter { it.isNotBlank() }
      .mapNotNull { line ->
        val parts = line.split("|")
        val at = parts.getOrNull(1)?.toLongOrNull() ?: return@mapNotNull null
        parts[0] to at
      }

  private fun remember(context: Context, at: Long, mode: String) {
    val kept = pending(context).filter { it.first != mode } + (mode to at)
    writePending(context, kept)
  }

  private fun forget(context: Context, mode: String) {
    writePending(context, pending(context).filter { it.first != mode })
  }

  private fun clearPending(context: Context) = writePending(context, emptyList())

  private fun writePending(context: Context, entries: List<Pair<String, Long>>) {
    context
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_PENDING, entries.joinToString("\n") { "${it.first}|${it.second}" })
      .apply()
  }

  fun clear(context: Context) {
    val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
    for ((mode, _) in pending(context)) manager?.cancel(fireIntent(context, mode))
    clearPending(context)
    SpikeLog.clear(context, LOG_FILE)
    Log.i(TAG, "cleared")
  }

  // ---- observation ---------------------------------------------------------

  fun record(context: Context, line: String) = SpikeLog.append(context, LOG_FILE, TAG, line)

  private fun stamp(at: Long): String = SpikeLog.stamp(at)

  private fun canScheduleExact(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
    return manager?.canScheduleExactAlarms() == true
  }

  private fun isDeviceIdle(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
    val manager =
      context.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager ?: return false
    return manager.isDeviceIdleMode
  }

  fun isDebuggable(context: Context): Boolean =
    (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  private fun fireIntent(context: Context, mode: String): PendingIntent {
    val intent =
      Intent(context, ReminderFireReceiver::class.java).apply {
        action = ACTION_FIRE
        putExtra(EXTRA_MODE, mode)
        // Without this the extras of an existing PendingIntent are reused and
        // all three modes would report as whichever was registered first.
        data = android.net.Uri.parse("spike://reminder/$mode")
      }
    return PendingIntent.getBroadcast(
      context,
      mode.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun notify(context: Context, mode: String, drift: Long?) {
    try {
      val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

      manager.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, "Reminder spike", NotificationManager.IMPORTANCE_HIGH)
          .apply { description = "Proves a local reminder fires with the app dead" },
      )

      manager.notify(
        mode.hashCode(),
        Notification.Builder(context, CHANNEL_ID)
          .setSmallIcon(android.R.drawable.ic_popup_reminder)
          .setContentTitle("Local reminder · $mode")
          .setContentText(
            drift?.let { "fired ${it} ms after the scheduled instant" } ?: "fired (no record)",
          )
          .setAutoCancel(true)
          .build(),
      )
    } catch (cause: Exception) {
      Log.w(TAG, "could not post the spike notification", cause)
    }
  }
}

/** Receives the alarm itself. Not exported: only `AlarmManager` sends this. */
class ReminderFireReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    ReminderSpike.onFired(context, intent.getStringExtra(ReminderSpike.EXTRA_MODE) ?: "unknown")
  }
}

/**
 * Re-registers alarms the reboot destroyed.
 *
 * This receiver *is* the answer to "does a reminder survive a reboot" — the
 * alarm does not, and this is the standard and only way to get it back.
 */
class ReminderBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    ReminderSpike.rescheduleSurvivors(context, "woke on ${intent.action}")
  }
}

/**
 * Drives the spike from `adb`, so the run never involves opening the app.
 *
 * That matters: launching the app to schedule an alarm takes the process out of
 * the state being tested. Ignored entirely in a release build.
 */
class ReminderCommandReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (!ReminderSpike.isDebuggable(context)) return

    when (intent.action) {
      ReminderSpike.ACTION_SCHEDULE -> {
        val delay = intent.getLongExtra(ReminderSpike.EXTRA_DELAY_SECONDS, 60L)
        ReminderSpike.scheduleAll(context, delay)
      }
      ReminderSpike.ACTION_CLEAR -> ReminderSpike.clear(context)
    }
  }
}

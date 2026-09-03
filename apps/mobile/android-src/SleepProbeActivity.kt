package dev.nfctags.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * Does anything actually put sleep into Health Connect on this phone?
 *
 * The question that decides whether a sleep habit fed by a watch is a feature or
 * a wish. Fitbit's Health Connect support has been partial and regional, and the
 * whole design — a `SleepSessionRecord` becoming an event with `source: 'health'`,
 * the engine doing the rest — rests on records being there to read. Five minutes
 * of finding out is cheaper than a week of building against an assumption.
 *
 * **Read only, and it must stay that way.** No `insertRecords`, no
 * `deleteRecords`, no `WRITE_SLEEP` permission requested. Somebody's sleep
 * history is not ours to alter, and the one instruction attached to this probe
 * was not to touch it.
 *
 * What it reports, and why each part matters:
 *
 *  - **Who wrote each session.** `dataOrigin.packageName` is the difference
 *    between "Fitbit syncs to Health Connect" and "something else does".
 *  - **How long each was**, which is what a "sleep at least six hours" habit
 *    would compare against a target.
 *  - **Which local dates it spans.** A session crossing midnight belongs to one
 *    day and the decision is that it belongs to the day it *started* — the night
 *    is the result of that evening — so the probe prints both ends and lets the
 *    rule be checked against real data rather than assumed.
 *  - **Whether stages are present**, since a provider that writes only a total
 *    and one that writes stages are different integrations.
 *
 *     adb shell am start -n dev.nfctags.mobile/.SleepProbeActivity
 */
class SleepProbeActivity : ComponentActivity() {
  private val permissions = setOf(HealthPermission.getReadPermission(SleepSessionRecord::class))

  private val request =
    registerForActivityResult(PermissionController.createRequestPermissionResultContract()) {
      granted ->
      if (granted.containsAll(permissions)) read() else finishWith("read permission denied")
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    SpikeLog.clear(this, LOG_FILE)

    val status = HealthConnectClient.getSdkStatus(this)
    record("sdk status = $status")
    if (status != HealthConnectClient.SDK_AVAILABLE) {
      finishWith("Health Connect is not usable on this device")
      return
    }

    CoroutineScope(Dispatchers.Main).launch {
      val granted =
        runCatching { client().permissionController.getGrantedPermissions() }
          .getOrElse {
            finishWith("could not read granted permissions: ${it.message}")
            return@launch
          }

      if (granted.containsAll(permissions)) read() else request.launch(permissions)
    }
  }

  private fun read() {
    CoroutineScope(Dispatchers.Main).launch {
      val zone = ZoneId.systemDefault()
      val until = Instant.now()
      val from = until.minus(DAYS, ChronoUnit.DAYS)

      val response =
        runCatching {
          client()
            .readRecords(
              ReadRecordsRequest(
                recordType = SleepSessionRecord::class,
                timeRangeFilter = TimeRangeFilter.between(from, until),
              ),
            )
        }
          .getOrElse {
            finishWith("read failed: ${it::class.simpleName}: ${it.message}")
            return@launch
          }

      record("sessions in the last $DAYS days = ${response.records.size}")

      val writers = response.records.map { it.metadata.dataOrigin.packageName }.distinct()
      record("written by = $writers")

      // Sorted so two sessions the same night — a real nap plus the overnight
      // sleep, or a provider re-logging a partial record — sit next to each
      // other and an overlap is visible by eye rather than by cross-referencing
      // eight lines.
      val sorted = response.records.sortedBy { it.startTime }

      // The watermark has to be the furthest end seen so far, not the end of
      // whichever session was last in start order. A nap that starts and ends
      // entirely inside the overnight session that came before it still sorts
      // after that session, and if we just recorded its own (earlier) end
      // we'd let the watermark retreat — which clears the overlap flag on the
      // very next record even though it is still nested inside the overnight
      // one. A contained session is exactly the case this probe is for: it is
      // the one a naive "compare to the previous record" check misses.
      var latestEndSoFar: Instant? = null

      for (session in sorted) {
        val hours = Duration.between(session.startTime, session.endTime).toMinutes() / 60.0
        val startedAt = session.startTime.atZone(zone)
        val endedAt = session.endTime.atZone(zone)
        val overlapsSomethingEarlier = latestEndSoFar?.let { it > session.startTime } ?: false

        val startText = startedAt.format(LOG_DATE_TIME)
        val endText =
          if (endedAt.toLocalDate() == startedAt.toLocalDate()) {
            endedAt.format(LOG_TIME_ONLY)
          } else {
            endedAt.format(LOG_DATE_TIME)
          }

        record(
          "· $startText -> $endText · ${"%.2f".format(hours)} h · " +
            "stages=${session.stages.size} · from ${session.metadata.dataOrigin.packageName}" +
            // "an earlier record" rather than "the previous one": the watermark
            // is the furthest end so far, so what this overlaps may be several
            // lines up. Naming the wrong record would send somebody looking at
            // the wrong one.
            (if (overlapsSomethingEarlier) " · OVERLAPS AN EARLIER RECORD" else ""),
        )
        latestEndSoFar = latestEndSoFar?.let { maxOf(it, session.endTime) } ?: session.endTime
      }

      finishWith("read-only probe done")
    }
  }

  private fun client(): HealthConnectClient = HealthConnectClient.getOrCreate(this)

  private fun record(line: String) = SpikeLog.append(this, LOG_FILE, TAG, line)

  private fun finishWith(verdict: String) {
    record("VERDICT: $verdict")
    finish()
  }

  private companion object {
    const val LOG_FILE = "spike-sleep.log"
    const val TAG = "SleepProbe"
    const val DAYS = 8L

    // Fixed pattern and Locale.US rather than a locale-default formatter: this
    // line gets read by eye off a device that could be set to any locale, and
    // a probe whose timestamps reshuffle by phone is not something you can
    // compare across runs or hand to someone else to read.
    //
    // A weekday and no year, because the window is DAYS long: "which night was
    // this" is the question being asked of a sleep session, and 2026 answers
    // nothing. Twenty-four hours for the same reason — a session that starts at
    // 11:10 PM and ends at 6:45 AM is easier to read as 23:10 to 06:45, and it
    // sorts the way it reads.
    val LOG_DATE_TIME: DateTimeFormatter =
      DateTimeFormatter.ofPattern("EEE d MMM HH:mm", Locale.US)
    val LOG_TIME_ONLY: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)
  }
}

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
import java.time.temporal.ChronoUnit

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

      for (session in response.records) {
        val hours = Duration.between(session.startTime, session.endTime).toMinutes() / 60.0
        val startedOn = session.startTime.atZone(zone).toLocalDate()
        val endedOn = session.endTime.atZone(zone).toLocalDate()

        record(
          "· ${"%.2f".format(hours)} h · started $startedOn · ended $endedOn · " +
            "stages=${session.stages.size} · from ${session.metadata.dataOrigin.packageName}",
        )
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
  }
}

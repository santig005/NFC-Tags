package dev.nfctags.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.aggregate.AggregationResult
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.HydrationRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.health.connect.client.units.Volume
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime

/**
 * Spike: can the app put a glass of water into Health Connect by itself?
 *
 * This is the question that started the architecture conversation, and the
 * answer decides whether the integration is even reachable from a server.
 *
 * The relevant fact is that **Health Connect has no server API at all**. It is
 * an on-device datastore reached over binder, and the only caller that can write
 * to it is an app on the same phone holding a runtime permission the user
 * granted. Google Fit's REST API was the one server-side route that ever
 * existed, and it is being turned down. HealthKit never had one.
 *
 * So a server-authoritative design cannot write hydration directly. It would
 * have to push to the phone and have the app do it — a round trip over the
 * internet to reach something 5 cm away, and only as reliable as the push.
 *
 * What this run establishes, in order:
 *
 *  1. Health Connect is present and usable on this device.
 *  2. The write permission can be obtained.
 *  3. A `HydrationRecord` written from here actually lands.
 *  4. It reads back, so this is a real write and not a silent no-op.
 *  5. What it costs in milliseconds — the number that says whether this can sit
 *     on the tap path or has to happen after it.
 *
 * `Metadata.manualEntry(clientRecordId)` is the detail worth noticing. Health
 * Connect deduplicates on that id, so passing the tap's own `client_event_id`
 * makes the write idempotent with the same key that already makes the queue and
 * the spool handoff safe. Replaying an event cannot double-count the water.
 *
 * Launched from `adb` rather than wired into the UI, because the point is to
 * find out whether it works before deciding where it belongs:
 *
 *     adb shell am start -n dev.nfctags.mobile/.HealthSpikeActivity
 */
class HealthSpikeActivity : ComponentActivity() {
  private val permissions =
    setOf(
      HealthPermission.getWritePermission(HydrationRecord::class),
      // Read is here only so the run can prove the write landed. A real
      // integration that only contributes data would not ask for it.
      HealthPermission.getReadPermission(HydrationRecord::class),
    )

  /**
   * Registered as a field because `registerForActivityResult` has to be called
   * before the activity reaches STARTED.
   */
  private val request =
    registerForActivityResult(PermissionController.createRequestPermissionResultContract()) {
      granted ->
      record("permission result · granted=${granted.size}/${permissions.size}")
      if (granted.containsAll(permissions)) writeAndReadBack() else finishWith("permission denied")
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    SpikeLog.clear(this, LOG_FILE)

    val status = HealthConnectClient.getSdkStatus(this)
    record("sdk status = ${describe(status)}")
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

      record("already granted = ${granted.intersect(permissions).size}/${permissions.size}")
      when {
        !granted.containsAll(permissions) -> request.launch(permissions)
        // `--ez read_only true` answers "is the data actually in there" without
        // adding another glass to the total, which a re-run otherwise would.
        intent.getBooleanExtra("read_only", false) -> readOnly()
        else -> writeAndReadBack()
      }
    }
  }

  private fun readOnly() {
    CoroutineScope(Dispatchers.Main).launch {
      val zone = ZoneId.systemDefault()
      val startOfDay = ZonedDateTime.now(zone).toLocalDate().atStartOfDay(zone).toInstant()

      val total =
        runCatching {
          client()
            .aggregate(
              AggregateRequest(
                metrics = setOf(HydrationRecord.VOLUME_TOTAL),
                timeRangeFilter = TimeRangeFilter.between(startOfDay, Instant.now()),
              ),
            )
        }
          .getOrElse {
            finishWith("read failed: ${it.message}")
            return@launch
          }

      record("READ ONLY · today = ${describeTotal(total)}")
      // Every writer that contributed, which is what says whether the entries
      // are visible as ours or filed under something else.
      record("data origins today = ${total.dataOrigins.map { it.packageName }}")
      finishWith("read-only done")
    }
  }

  private fun writeAndReadBack() {
    CoroutineScope(Dispatchers.Main).launch {
      val now = Instant.now()
      val zone = ZoneId.systemDefault()
      val offset = zone.rules.getOffset(now)

      // The id a tap would carry. Writing twice with the same one is the
      // idempotency claim, so the run makes it rather than assuming it.
      val clientRecordId = "spike-${now.toEpochMilli()}"

      val glass =
        HydrationRecord(
          startTime = now.minusSeconds(60),
          startZoneOffset = offset,
          endTime = now,
          endZoneOffset = offset,
          volume = Volume.milliliters(250.0),
          metadata = Metadata.manualEntry(clientRecordId),
        )

      val startedAt = System.nanoTime()
      val inserted =
        runCatching { client().insertRecords(listOf(glass)) }
          .getOrElse {
            finishWith("insert failed: ${it::class.simpleName}: ${it.message}")
            return@launch
          }
      val writeMs = (System.nanoTime() - startedAt) / 1_000_000.0

      record("WROTE 250 ml · ${inserted.recordIdsList.size} id(s) · ${"%.1f".format(writeMs)} ms")

      // Same client id again. If Health Connect deduplicates, today's total does
      // not move; if it does not, the second write is visible in the number.
      val replayed =
        runCatching {
          client()
            .insertRecords(
              listOf(
                HydrationRecord(
                  startTime = now.minusSeconds(60),
                  startZoneOffset = offset,
                  endTime = now,
                  endZoneOffset = offset,
                  volume = Volume.milliliters(250.0),
                  metadata = Metadata.manualEntry(clientRecordId),
                ),
              ),
            )
            .recordIdsList
            .size
        }
          .getOrElse { -1 }
      record("replayed the same clientRecordId · ${replayed} id(s) returned")

      val startOfDay = ZonedDateTime.now(zone).toLocalDate().atStartOfDay(zone).toInstant()
      val total =
        runCatching {
          client()
            .aggregate(
              AggregateRequest(
                metrics = setOf(HydrationRecord.VOLUME_TOTAL),
                timeRangeFilter = TimeRangeFilter.between(startOfDay, Instant.now()),
              ),
            )
        }
          .getOrElse {
            finishWith("read-back failed: ${it.message}")
            return@launch
          }

      record("READ BACK today = ${describeTotal(total)}")
      finishWith("done")
    }
  }

  private fun client(): HealthConnectClient = HealthConnectClient.getOrCreate(this)

  private fun describeTotal(result: AggregationResult): String {
    // `inMilliliters`, not `milliliters`: the Kotlin property carries a
    // `@JvmName` so Java sees `getMilliliters()`. Reading the decompiled class
    // gives the Java name and Kotlin then refuses it.
    val volume: Volume? = result[HydrationRecord.VOLUME_TOTAL]
    return if (volume == null) "no data" else "${volume.inMilliliters} ml"
  }

  private fun describe(status: Int): String =
    when (status) {
      HealthConnectClient.SDK_AVAILABLE -> "SDK_AVAILABLE"
      HealthConnectClient.SDK_UNAVAILABLE -> "SDK_UNAVAILABLE"
      HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED ->
        "SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED"
      else -> "unknown($status)"
    }

  private fun record(line: String) = SpikeLog.append(this, LOG_FILE, TAG, line)

  private fun finishWith(verdict: String) {
    record("VERDICT: $verdict")
    finish()
  }

  private companion object {
    const val LOG_FILE = "spike-health.log"
    const val TAG = "HealthSpike"
  }
}

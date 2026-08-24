package dev.nfctags.mobile

import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.HydrationRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.units.Volume
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId

/**
 * The one thing on this phone that can put a glass of water into Health Connect.
 *
 * Native because it has to be: Health Connect is reached over binder by an app on
 * the same device holding a runtime permission, and it has no server API at all
 * — Google Fit's REST API was the only server-side route that ever existed and is
 * being turned down. `docs/where-the-engine-runs.md` §3.3 has the spike that
 * settled the mechanics, including the number that matters here: 84.7 ms cold,
 * 4.8 ms warm.
 *
 * **Write only, deliberately.** `SleepSessionRecord` and `ExerciseSessionRecord`
 * are readable too, and reading them would let a window close with no tap behind
 * it — which breaks "the windows are the plan; the events are the record" and
 * needs a new `health` event source and a decision about whether a sensor
 * carries the same authority as a deliberate gesture. That is a different
 * feature and it is not this one.
 *
 * Idempotency is `clientRecordId`, and it is the tap's own `client_event_id`.
 * Health Connect deduplicates on it, so replaying an event — a queue drained
 * twice, a restore, a spool ingested again — cannot double-count the water.
 * `deleteRecords` takes the same key, so an undo maps one to one.
 *
 * Everything here answers rather than throws. This module sits *beside* the
 * logging path, never inside it: the entry is already in the local database
 * before anything below runs, and a phone with Health Connect uninstalled, the
 * permission refused, or the data store unavailable must record habits exactly
 * as well as one without.
 */
class HealthConnectModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

  private val writePermission = HealthPermission.getWritePermission(HydrationRecord::class)

  override fun getName(): String = NAME

  /**
   * Whether this device could ever do it, before asking anybody for anything.
   *
   * Three answers rather than two, because "not installed" and "needs updating"
   * are different sentences to put in front of a person and only one of them is
   * fixed by opening the Play Store.
   */
  @ReactMethod
  fun status(promise: Promise) {
    val status =
      runCatching { HealthConnectClient.getSdkStatus(reactApplicationContext) }
        .getOrElse {
          promise.resolve(UNAVAILABLE)
          return
        }

    promise.resolve(
      when (status) {
        HealthConnectClient.SDK_AVAILABLE -> AVAILABLE
        HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> UPDATE_REQUIRED
        else -> UNAVAILABLE
      },
    )
  }

  /** Whether the write permission is already held. Never asks; see `requestPermission`. */
  @ReactMethod
  fun hasPermission(promise: Promise) {
    scope.launch {
      val granted =
        runCatching { client().permissionController.getGrantedPermissions() }
          .getOrElse {
            promise.resolve(false)
            return@launch
          }

      promise.resolve(granted.contains(writePermission))
    }
  }

  /**
   * Opens Health Connect's own permission screen.
   *
   * Fired rather than awaited, and the caller re-checks `hasPermission` when the
   * app comes back. Awaiting it would mean registering an activity result
   * launcher from a module that does not own the activity's lifecycle, and the
   * contract has to be registered before the activity reaches STARTED — a rule
   * this cannot honour and would have to work around. Re-asking is cheap and
   * cannot go stale.
   */
  @ReactMethod
  fun requestPermission(promise: Promise) {
    // Through the React context rather than the base class: `currentActivity` is
    // not exposed as a Kotlin property on the module in this React Native.
    val activity = reactApplicationContext.currentActivity
    if (activity == null) {
      promise.resolve(false)
      return
    }

    val intent =
      runCatching {
        PermissionController.createRequestPermissionResultContract()
          .createIntent(activity, setOf(writePermission))
      }
        .getOrElse {
          promise.resolve(false)
          return
        }

    activity.startActivity(intent)
    promise.resolve(true)
  }

  /**
   * Records a volume of water, keyed by the entry that caused it.
   *
   * `startTime` is a minute before `endTime` rather than the same instant:
   * Health Connect rejects a zero-length interval, and a glass of water is a
   * thing that took a moment rather than an event with no duration.
   */
  @ReactMethod
  fun writeHydration(clientRecordId: String, millilitres: Double, atMillis: Double, promise: Promise) {
    scope.launch {
      val at = Instant.ofEpochMilli(atMillis.toLong())
      val offset = ZoneId.systemDefault().rules.getOffset(at)

      val record =
        HydrationRecord(
          startTime = at.minusSeconds(60),
          startZoneOffset = offset,
          endTime = at,
          endZoneOffset = offset,
          volume = Volume.milliliters(millilitres),
          metadata = Metadata.manualEntry(clientRecordId),
        )

      runCatching { client().insertRecords(listOf(record)) }
        .onSuccess { promise.resolve(true) }
        .onFailure { promise.reject(FAILED, describe(it), it) }
    }
  }

  /**
   * Takes one back, by the same key.
   *
   * Deleting something that was never written is not an error: an undo of an
   * entry made before this integration existed, or on a phone where the
   * permission was refused at the time, has nothing to remove and has still
   * succeeded at what it was asked to do.
   */
  @ReactMethod
  fun deleteHydration(clientRecordId: String, promise: Promise) {
    scope.launch {
      runCatching {
        client()
          .deleteRecords(
            recordType = HydrationRecord::class,
            recordIdsList = emptyList(),
            clientRecordIdsList = listOf(clientRecordId),
          )
      }
        .onSuccess { promise.resolve(true) }
        .onFailure { promise.resolve(false) }
    }
  }

  private fun client(): HealthConnectClient =
    HealthConnectClient.getOrCreate(reactApplicationContext)

  private fun describe(cause: Throwable): String =
    "${cause::class.simpleName}: ${cause.message ?: "no message"}"

  companion object {
    const val NAME = "NfcTagsHealth"

    private const val AVAILABLE = "available"
    private const val UNAVAILABLE = "unavailable"
    private const val UPDATE_REQUIRED = "update_required"
    private const val FAILED = "health_write_failed"
  }
}

package dev.nfctags.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log

/**
 * What the tap feels like.
 *
 * This replaces the toast, and the reason is not cosmetic. A toast is drawn by a
 * window owned by the app's own process — the system takes the request and calls
 * back into the process to show it. The tap process calls `finish()` immediately
 * and holds no component, which makes it exactly the candidate to be reaped
 * before that callback arrives. It was the one part of the tap that could fail in
 * silence.
 *
 * A notification is rendered by the system and survives the process dying. The
 * vibration is the same bargain: `Vibrator` is a system service, so the buzz is
 * already the system's problem by the time this returns.
 *
 * Both are local and immediate. Neither waits for the network, which is the whole
 * point — the server's own sentence arrives later, when the queue drains.
 */
object TapFeedback {
  private const val CHANNEL_ID = "tap"
  private const val CHANNEL_NAME = "Taps"

  /**
   * One notification, replaced each time rather than stacked.
   *
   * Ten glasses of water should not be ten rows in the shade. What matters is the
   * most recent tap, and that it appeared at all.
   */
  private const val NOTIFICATION_ID = 1

  private const val VIBRATION_MS = 40L

  /** Fires the buzz and posts the confirmation. Never throws. */
  fun confirm(context: Context, label: String?, failure: String?) {
    vibrate(context)
    notify(context, label, failure)
  }

  private fun vibrate(context: Context) {
    try {
      val vibrator =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          val manager =
            context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
          manager?.defaultVibrator
        } else {
          @Suppress("DEPRECATION")
          context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }

      // Short and single. A tap is an acknowledgement, not an alarm.
      vibrator?.vibrate(
        VibrationEffect.createOneShot(VIBRATION_MS, VibrationEffect.DEFAULT_AMPLITUDE),
      )
    } catch (cause: Exception) {
      Log.w(TAG, "could not vibrate", cause)
    }
  }

  private fun notify(context: Context, label: String?, failure: String?) {
    try {
      val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

      // Idempotent, and cheap enough to do here rather than in Application.onCreate
      // — which is the one place in this app where startup cost is the product.
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT)
          .apply {
            description = "Confirms a sticker tap the moment it is captured"
            // The activity already vibrated; letting the channel do it too would
            // buzz twice for one tap.
            enableVibration(false)
            setShowBadge(false)
          },
      )

      val title =
        when {
          failure != null -> "Tap not recorded"
          label != null -> "$label recorded"
          // No cache yet, or a tag the server has not told us about. Honest rather
          // than guessing at a name.
          else -> "Tap recorded"
        }

      val notification =
        Notification.Builder(context, CHANNEL_ID)
          .setSmallIcon(android.R.drawable.ic_dialog_info)
          .setContentTitle(title)
          .setContentText(if (failure != null) failure else "Sending when there is a connection")
          .setAutoCancel(true)
          .setContentIntent(openApp(context))
          .build()

      manager.notify(NOTIFICATION_ID, notification)
    } catch (cause: Exception) {
      // Most likely POST_NOTIFICATIONS was never granted. The tap is already on
      // disk by this point, so this is feedback lost, not data.
      Log.w(TAG, "could not post the tap notification", cause)
    }
  }

  /** Tapping the notification opens the app — the only thing that should. */
  private fun openApp(context: Context): PendingIntent? {
    val intent =
      context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null

    return PendingIntent.getActivity(
      context,
      0,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private const val TAG = "TapFeedback"
}

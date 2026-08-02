package dev.nfctags.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import java.util.UUID

/**
 * The instant tap.
 *
 * Android's tag dispatch launches this directly, with no chooser, because only
 * this app declares the host and the `/t/` prefix. It draws nothing, touches no
 * network and finishes in milliseconds: it reads the tag id, writes one spool
 * file and shows a local toast.
 *
 * A plain `Activity`, not Expo's or AppCompat's, and that is deliberate. This is
 * the one path in the app where the cost of what is loaded is the product.
 */
class TapActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    val onCreateAt = StartupMarks.nowMs()
    super.onCreate(savedInstanceState)
    StartupMarks.recordProcessStart()
    capture(intent, onCreateAt)
  }

  /**
   * `singleTask` plus an immediate `finish()` makes this nearly unreachable, but
   * "nearly" would mean a silently dropped tap during the finish animation.
   */
  override fun onNewIntent(intent: Intent) {
    val at = StartupMarks.nowMs()
    super.onNewIntent(intent)
    capture(intent, at)
  }

  private fun capture(intent: Intent?, onCreateAt: Long) {
    val tagId = tagIdFrom(intent?.data)
    val clientEventId = UUID.randomUUID().toString()
    val idGeneratedAt = StartupMarks.nowMs()

    var spoolWrittenAt = StartupMarks.UNSET
    var failure: String? = null

    if (tagId == null) {
      failure = "no tag id in the dispatched URI"
      Log.w(TAG, failure + ": " + intent?.data)
    } else {
      try {
        TapSpool.write(
          this,
          TapSpool.Entry(
            clientEventId = clientEventId,
            tagId = tagId,
            occurredAt = System.currentTimeMillis(),
          ),
        )
        spoolWrittenAt = StartupMarks.nowMs()
      } catch (cause: Exception) {
        failure = "spool write failed: " + cause.message
        Log.e(TAG, failure, cause)
      }
    }

    // Local and immediate. The name comes from a cache JS keeps up to date, so
    // this can say "Water" rather than "Recorded" without asking anyone — and
    // falls back to the generic wording when there is no cache yet. The server's
    // own sentence arrives later, when the drain answers; nothing here waits.
    TapFeedback.confirm(this, TapLabels.labelFor(this, tagId), failure)
    val toastRequestedAt = StartupMarks.nowMs()

    finish()
    val finishAt = StartupMarks.nowMs()

    TapMetrics.write(
      this,
      TapMetrics.Sample(
        clientEventId = clientEventId,
        tagId = tagId,
        tapActivityOnCreate = onCreateAt,
        tapIdGenerated = idGeneratedAt,
        spoolWritten = spoolWrittenAt,
        toastRequested = toastRequestedAt,
        finishCalled = finishAt,
        failure = failure,
      ),
    )
  }

  /**
   * The tag carries `https://<host>/t/<tag_id>` and nothing else, so the id is
   * whatever follows the prefix. Anything with another segment in it is not a tag
   * URL and is refused rather than guessed at.
   */
  private fun tagIdFrom(uri: Uri?): String? {
    val path = uri?.path ?: return null
    if (!path.startsWith(PATH_PREFIX)) return null

    val candidate = path.removePrefix(PATH_PREFIX).trim()
    if (candidate.isEmpty() || candidate.contains("/")) return null
    return candidate
  }

  private companion object {
    const val TAG = "TapActivity"
    const val PATH_PREFIX = "/t/"
  }
}

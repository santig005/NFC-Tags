package dev.nfctags.mobile

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import org.json.JSONObject

/**
 * The seam: one file per tap.
 *
 * The native layer only ever captures. It never reads the queue, never counts
 * attempts and never sends — JS owns all of that. Which is why this needs no
 * schema, no lock and no database open on the critical path of a tap.
 *
 * `rename()` within a directory is atomic, so a reader never sees a half-written
 * entry. The `fsync` before it is not needed for the threat actually being
 * designed for — the process being reaped, where the page cache survives — but it
 * is cheap enough to do anyway.
 */
object TapSpool {
  const val DIRECTORY = "spool"

  private const val EXTENSION = ".json"
  private const val TEMP_EXTENSION = ".tmp"

  data class Entry(
    /** Generated at the tap and never regenerated: this is what makes delivery retryable. */
    val clientEventId: String,
    val tagId: String,
    /** Wall clock, because the server needs when the tap happened, not when it was sent. */
    val occurredAt: Long,
  )

  fun directory(context: Context): File = File(context.filesDir, DIRECTORY)

  fun write(context: Context, entry: Entry): File {
    val directory = directory(context)
    if (!directory.exists() && !directory.mkdirs()) {
      throw IOException("could not create the spool directory")
    }

    val temporary = File(directory, entry.clientEventId + TEMP_EXTENSION)
    val target = File(directory, entry.clientEventId + EXTENSION)

    val payload =
      JSONObject()
        .put("client_event_id", entry.clientEventId)
        .put("tag_id", entry.tagId)
        .put("source", "nfc")
        .put("occurred_at", entry.occurredAt)
        .toString()

    FileOutputStream(temporary).use { out ->
      out.write(payload.toByteArray(Charsets.UTF_8))
      out.flush()
      out.fd.sync()
    }

    // Note that the containing directory is not synced — the JVM has no portable
    // way to do it. A power cut between the rename and the directory reaching
    // disk can still lose the entry; process death cannot.
    if (!temporary.renameTo(target)) {
      temporary.delete()
      throw IOException("could not rename the spool entry into place")
    }

    return target
  }
}

package dev.nfctags.mobile

import android.content.Context
import java.io.File
import org.json.JSONObject

/**
 * What a sticker is called, so the tap can say it before the server does.
 *
 * The meaning of a tag lives on the server — the chip carries an opaque id and
 * nothing else, deliberately. But the confirmation has to appear in
 * milliseconds, long before anything reaches the network, and "Recorded" is a
 * much worse thing to feel than "Water".
 *
 * So this is a **cache, in the other direction of the spool**: JS writes it after
 * a sync, Kotlin reads it at the tap. Same atomic rename, same one-way ownership,
 * no schema shared between two languages beyond one flat object.
 *
 * Being stale is safe by construction. A tap sends the *tag id*, never a label or
 * an amount, so the server resolves what it means at the moment it applies it.
 * The worst a stale cache can do is name the notification wrong; it can never
 * record the wrong thing.
 */
object TapLabels {
  const val FILE_NAME = "labels.json"

  private const val TAGS = "tags"

  fun file(context: Context): File = File(context.filesDir, FILE_NAME)

  /**
   * The label for a tag, or `null` when there is no cache yet, the file is
   * unreadable, or this tag is not in it.
   *
   * Never throws. This runs on the critical path of a tap, and a missing label is
   * a cosmetic problem — losing the tap because of one would not be.
   */
  fun labelFor(context: Context, tagId: String?): String? {
    if (tagId == null) return null

    return try {
      val source = file(context)
      if (!source.exists()) return null

      val tags = JSONObject(source.readText(Charsets.UTF_8)).optJSONObject(TAGS) ?: return null
      tags.optString(tagId).takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
      null
    }
  }
}

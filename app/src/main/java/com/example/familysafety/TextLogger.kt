package com.example.familysafety

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.LinkedHashSet
import java.util.Locale
import java.util.regex.Pattern

/**
 * Lightweight text capture — the counterpart to [ShotUploader] for things a screenshot
 * can't reliably catch.
 *
 * Why this exists: the OS rate-limits takeScreenshot() to ~1/sec, so a link that opens
 * another app and closes again in a few hundred milliseconds, or a message that is typed,
 * sent and deleted between two shots, can slip through the gaps. Reading the TEXT off the
 * accessibility tree has NO such rate limit, so we record it the instant the event fires.
 *
 * Writes tiny docs to devices/{id}/events:
 *   type  = "link" | "tap" | "message"
 *   text  = the visible text / button label / message body (emojis preserved as-is)
 *   url   = the extracted http(s) link, for type == "link"
 *   pkg   = foreground app package
 *   category, time, hourStart, hourLabel, day, dayLabel  (mirrors the screens index so the
 *           dashboard can group text events by hour/day exactly like it groups screenshots)
 *
 * Everything here is on-device; no cloud image upload, no analysis.
 */
object TextLogger {

    // http/https links, and bare www.*/domain-style links, anywhere in a string.
    private val URL_RE: Pattern = Pattern.compile(
        "((https?://|www\\.)[\\w\\-._~:/?#\\[\\]@!$&'()*+,;=%]+" +
            "|\\b[\\w\\-]+(\\.[\\w\\-]+)+(/[\\w\\-._~:/?#\\[\\]@!$&'()*+,;=%]*)?)",
        Pattern.CASE_INSENSITIVE
    )

    // Short de-dupe memory so the same message/link isn't logged over and over as the
    // accessibility tree re-fires content-changed events for the same screen. Capped.
    private val recent = object : LinkedHashSet<String>() {}
    private const val RECENT_CAP = 400

    private fun seenBefore(key: String): Boolean {
        synchronized(recent) {
            if (recent.contains(key)) return true
            recent.add(key)
            if (recent.size > RECENT_CAP) {
                val it = recent.iterator()
                // Drop the oldest ~quarter in one pass.
                var drop = RECENT_CAP / 4
                while (drop-- > 0 && it.hasNext()) { it.next(); it.remove() }
            }
            return false
        }
    }

    /** Pull every http/https/www/domain link out of [text]. */
    fun extractUrls(text: String?): List<String> {
        if (text.isNullOrBlank()) return emptyList()
        val out = ArrayList<String>()
        val m = URL_RE.matcher(text)
        while (m.find()) {
            var u = m.group().trim().trimEnd('.', ',', ')', ']', '>', '"', '\'')
            // Ignore trivial "a.b" style noise like file names or version numbers.
            if (u.length < 4) continue
            if (!u.contains("://") && !u.startsWith("www.") && !looksLikeDomain(u)) continue
            out.add(u)
        }
        return out
    }

    private fun looksLikeDomain(s: String): Boolean {
        val host = s.substringBefore('/')
        val dot = host.lastIndexOf('.')
        if (dot <= 0 || dot >= host.length - 2) return false
        val tld = host.substring(dot + 1)
        return tld.length in 2..24 && tld.all { it.isLetter() }
    }

    /** Record a captured link. De-duped within a short window per (url + pkg). [conv] = the chat/
     *  contact name on screen when it was captured, when known. */
    fun logLink(context: Context, db: FirebaseFirestore, url: String, pkg: String?, category: String, conv: String? = null) {
        if (url.isBlank()) return
        if (seenBefore("L|$pkg|$url")) return
        write(context, db, "link", text = url, url = url, pkg = pkg, category = category, conv = conv)
    }

    /** Record a button/link tap's label (what was pressed), even when no screenshot made it. */
    fun logTap(context: Context, db: FirebaseFirestore, label: String?, pkg: String?, category: String, conv: String? = null) {
        val l = label?.trim() ?: return
        if (l.isEmpty() || l.length > 300) return
        if (seenBefore("T|$pkg|$l")) return
        write(context, db, "tap", text = l, url = null, pkg = pkg, category = category, conv = conv)
    }

    /**
     * Record a chat message line. De-duped so the same bubble isn't stored repeatedly, which
     * means a message captured here survives even if the sender later deletes it. Emojis are
     * part of the node text and are stored verbatim. [conv] = the conversation/contact the chat
     * screen was showing, so the dashboard can say who it was with.
     */
    fun logMessage(context: Context, db: FirebaseFirestore, body: String?, pkg: String?, category: String, conv: String? = null) {
        val b = body?.trim() ?: return
        if (b.length < 1 || b.length > 1000) return
        if (seenBefore("M|$pkg|$b")) return
        write(context, db, "message", text = b, url = null, pkg = pkg, category = category, conv = conv)
        // A link shared inside a chat message is also logged as a link so it lands in the
        // links view with a proper URL.
        extractUrls(b).forEach { logLink(context, db, it, pkg, category, conv) }
    }

    private fun write(
        context: Context,
        db: FirebaseFirestore,
        type: String,
        text: String,
        url: String?,
        pkg: String?,
        category: String,
        conv: String? = null
    ) {
        if (FirebaseAuth.getInstance().currentUser == null) return
        val now = System.currentTimeMillis()

        val cal = Calendar.getInstance()
        cal.timeInMillis = now
        cal.set(Calendar.MINUTE, 0); cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0)
        val hourStart = cal.timeInMillis
        val hourLabel = SimpleDateFormat("h a", Locale.US).format(Date(hourStart))
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(now))
        val dayLabel = SimpleDateFormat("EEE, MMM d yyyy", Locale.US).format(Date(now))
        val timeLabel = SimpleDateFormat("h:mm:ss a", Locale.US).format(Date(now))

        val deviceRef = db.collection("devices").document(Config.deviceId(context))
        val doc = hashMapOf<String, Any>(
            "time" to now,
            "name" to timeLabel,
            "type" to type,
            "text" to text,
            "hourStart" to hourStart,
            "hourLabel" to hourLabel,
            "day" to day,
            "dayLabel" to dayLabel,
            "category" to category
        )
        if (!url.isNullOrEmpty()) doc["url"] = url
        if (!pkg.isNullOrEmpty()) doc["pkg"] = pkg
        if (!conv.isNullOrEmpty()) doc["conv"] = conv

        deviceRef.collection("events").add(doc)
        deviceRef.collection("hours").document(hourStart.toString()).set(
            hashMapOf(
                "hourStart" to hourStart,
                "hourEnd" to hourStart + 3_600_000L,
                "hourLabel" to hourLabel,
                "day" to day,
                "dayLabel" to dayLabel,
                "lastTime" to now,
                "eventCount" to FieldValue.increment(1)
            ),
            SetOptions.merge()
        )
    }
}

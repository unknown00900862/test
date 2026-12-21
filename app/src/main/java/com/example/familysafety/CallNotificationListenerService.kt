package com.example.familysafety

import android.app.Notification
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.util.Base64
import android.service.notification.StatusBarNotification
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import java.io.ByteArrayOutputStream

/**
 * Captures "app call" events (WhatsApp / Instagram / Snapchat / Telegram / etc.) by
 * reading their call notifications. This is METADATA ONLY — who/when/voice-or-video and
 * roughly how long. It CANNOT record or transcribe the audio: Android gives no third-party
 * app access to VoIP call audio. SIM/cellular calls are handled separately by the call log
 * (READ_CALL_LOG) in MonitorService, so the system dialer is intentionally excluded here.
 *
 * Requires "Notification access" to be granted once in Settings (a special access toggle).
 * Writes to Firestore under devices/{id}/appCalls.
 */
class CallNotificationListenerService : NotificationListenerService() {

    private val db by lazy { FirebaseFirestore.getInstance() }
    private val auth by lazy { FirebaseAuth.getInstance() }

    // Keys of calls currently showing a notification, so we log each call once and can
    // fill in a duration when it ends. key -> Firestore doc id (the call start time).
    private val active = HashMap<String, String>()
    private val startAt = HashMap<String, Long>()
    // Doc ids already recorded as a video call, so a later update doesn't re-write them.
    private val videoMarked = HashSet<String>()

    companion object {
        // "Family (3 messages)" -> "Family"
        private val COUNT_SUFFIX = Regex("\\s*\\(\\d+ (new )?messages?\\)\\s*$", RegexOption.IGNORE_CASE)

        // Messaging / VoIP apps whose calls we want to log. The phone's own dialer is NOT
        // here on purpose — SIM calls already come through the call log.
        private val CALL_APPS = mapOf(
            "com.whatsapp" to "WhatsApp",
            "com.whatsapp.w4b" to "WhatsApp Business",
            "com.instagram.android" to "Instagram",
            "com.snapchat.android" to "Snapchat",
            "org.telegram.messenger" to "Telegram",
            "org.thoughtcrime.securesms" to "Signal",
            "com.facebook.orca" to "Messenger",
            "com.facebook.mlite" to "Messenger Lite",
            "com.viber.voip" to "Viber",
            "com.skype.raider" to "Skype",
            "com.google.android.apps.tachyon" to "Google Meet",
            "com.discord" to "Discord",
            "com.microsoft.teams" to "Teams",
            "us.zoom.videomeetings" to "Zoom",
            "com.bsb.hike" to "Hike",
            "jp.naver.line.android" to "LINE",
            "com.imo.android.imoim" to "imo",
            "com.imo.android.imoimbeta" to "imo"
        )
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        sbn ?: return

        // Log EVERY notification as text (app, title, body, time) so the parent has a
        // complete record. Done before the call-specific handling below, which still logs
        // calls separately into appCalls.
        logNotification(sbn)

        val appName = CALL_APPS[sbn.packageName] ?: return
        val n = sbn.notification ?: return
        if (!looksLikeCall(n)) return

        val title = text(n, Notification.EXTRA_TITLE)
        val body = text(n, Notification.EXTRA_TEXT)
        val key = sbn.packageName + "|" + sbn.id + "|" + title

        if (active.containsKey(key)) {
            // Same call, a notification update. WhatsApp's first (ringing) notification can
            // be generic and only a later "Ongoing video call" update names the type — so if
            // this update reveals video and we logged voice, upgrade the record once.
            val id = active[key]
            if (id != null && id !in videoMarked && mediaKind(n) == "video") {
                videoMarked.add(id)
                ensureSignedIn {
                    deviceDoc().collection("appCalls").document(id).set(
                        hashMapOf("media" to "video") as Map<String, Any>, SetOptions.merge()
                    )
                }
            }
            return
        }

        val now = System.currentTimeMillis()
        val docId = now.toString()
        active[key] = docId
        startAt[key] = now
        val media = mediaKind(n)
        if (media == "video") videoMarked.add(docId)
        // Record the mic for this app (VoIP) call too, if enabled. Best-effort: when the calling app
        // holds the mic exclusively the recorder just won't start, which is fine.
        if (AudioCaptureService.callRecEnabled) AudioCaptureService.startCall(this, title, "app")

        ensureSignedIn {
            deviceDoc().collection("appCalls").document(docId).set(
                hashMapOf(
                    "package" to sbn.packageName,
                    "app" to appName,
                    "contact" to (title ?: ""),
                    "text" to (body ?: ""),
                    "media" to media,
                    "direction" to direction(n),
                    "time" to now,
                    "duration" to 0L,
                    "state" to "started"
                ),
                SetOptions.merge()
            )
        }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        sbn ?: return
        if (!CALL_APPS.containsKey(sbn.packageName)) return
        val n = sbn.notification ?: return
        val title = text(n, Notification.EXTRA_TITLE)
        val key = sbn.packageName + "|" + sbn.id + "|" + title
        val docId = active.remove(key) ?: return
        val start = startAt.remove(key) ?: return
        videoMarked.remove(docId)
        val durationSec = (System.currentTimeMillis() - start) / 1000L
        if (AudioCaptureService.callRecEnabled) AudioCaptureService.stopCall(this)

        ensureSignedIn {
            deviceDoc().collection("appCalls").document(docId).set(
                hashMapOf(
                    "duration" to durationSec,
                    "endTime" to System.currentTimeMillis(),
                    "state" to "ended"
                ),
                SetOptions.merge()
            )
        }
    }

    // Resolved app display names, cached so we don't hit PackageManager per notification.
    private val appNameCache = HashMap<String, String>()

    // Ids of chat messages already written this run, so a re-posted notification (apps
    // re-post the whole conversation on every new message) doesn't re-upload everything.
    // Writes use deterministic ids, so even after a restart a re-write is a harmless overwrite.
    private val loggedIds = object : LinkedHashMap<String, Boolean>(512, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > 2000
    }

    /**
     * Record a notification as text under devices/{id}/notifications.
     *
     * Chat apps (WhatsApp, Telegram, Messenger…) use MessagingStyle, which carries every
     * unread message of the conversation — with its sender, its own timestamp, any photo
     * attachment, and the child's own replies typed from the notification. Each message is
     * logged as its own doc (deterministic id → no duplicates), tagged with the conversation
     * name so the dashboard can group them into chats. Photos, when the app lets us read
     * them, are stored separately in notifImages so the list stays light.
     *
     * Everything else is logged as one text entry. Our own notifications and persistent ones
     * (media players, progress bars, foreground services) are skipped.
     */
    private fun logNotification(sbn: StatusBarNotification) {
        if (sbn.packageName == packageName) return
        val n = sbn.notification ?: return
        if ((n.flags and Notification.FLAG_ONGOING_EVENT) != 0) return
        // Group summaries ("5 new messages from 2 chats") just repeat the child notifications.
        if ((n.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val title = text(n, Notification.EXTRA_TITLE)
        val body = text(n, Notification.EXTRA_TEXT)
        val appName = appLabel(sbn.packageName)

        if (logMessagingStyle(sbn, n, title, appName)) return

        if (title.isNullOrEmpty() && body.isNullOrEmpty()) return
        val now = System.currentTimeMillis()
        // v1.40: apps re-post the same notification (progress, re-alerts, Jio/SIM status). Store
        // an identical title+text from the same app at most once per 30 minutes.
        val dupKey = sbn.packageName + "|" + (title ?: "") + "|" + (body ?: "")
        synchronized(recentPlain) {
            val prev = recentPlain[dupKey]
            if (prev != null && now - prev < 30 * 60_000L) return
            recentPlain[dupKey] = now
        }
        val doc = hashMapOf<String, Any>(
            "package" to sbn.packageName,
            "app" to appName,
            "title" to (title ?: ""),
            "text" to (body ?: ""),
            "category" to (n.category ?: ""),
            "time" to now
        )
        // Big-picture notifications (some apps attach the photo itself).
        val pic = bigPicture(n)
        ensureSignedIn {
            val ref = deviceDoc().collection("notifications").document()
            if (pic != null) {
                val b64 = encodeImage(pic)
                if (b64 != null) {
                    deviceDoc().collection("notifImages").document(ref.id)
                        .set(hashMapOf("image" to b64, "fmt" to "webp", "time" to now))
                    doc["img"] = ref.id
                }
            }
            if (PERSON_RE.containsMatchIn((title ?: "") + " " + (body ?: ""))) {
                val icon = largeIconBitmap(n)?.let { encodeImage(it) }
                if (icon != null) {
                    val iid = ref.id + "_icon"
                    deviceDoc().collection("notifImages").document(iid)
                        .set(hashMapOf("image" to icon, "fmt" to "webp", "time" to now))
                    doc["icon"] = iid
                }
            }
            ref.set(doc)
        }
    }

    /** Logs each MessagingStyle message; returns false if the notification isn't one. */
    private fun logMessagingStyle(
        sbn: StatusBarNotification, n: Notification, title: String?, appName: String
    ): Boolean {
        val extras = n.extras ?: return false
        @Suppress("DEPRECATION")
        val arr = extras.getParcelableArray(Notification.EXTRA_MESSAGES) ?: return false
        val msgs = arr.mapNotNull { it as? Bundle }
        if (msgs.isEmpty()) return false

        val isGroup = extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false)
        val convTitle = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString()
            ?.replace(COUNT_SUFFIX, "")?.trim()?.ifEmpty { null }
        val selfName = selfName(extras)

        // For a 1:1 chat the conversation is the other person: the first incoming sender.
        val firstIncoming = msgs.firstNotNullOfOrNull { m ->
            senderName(m)?.takeIf { selfName == null || it != selfName }
        }
        val conv = convTitle ?: firstIncoming ?: title ?: appName

        ensureSignedIn {
            for (m in msgs) {
                val msgText = m.getCharSequence("text")?.toString()?.trim() ?: ""
                val msgTime = m.getLong("time", 0L).takeIf { it > 0 } ?: System.currentTimeMillis()
                val sender = senderName(m)
                val mime = m.getString("type")
                @Suppress("DEPRECATION")
                val uri = m.getParcelable<Uri>("uri")
                if (msgText.isEmpty() && uri == null) continue

                val outgoing = sender == null || (selfName != null && sender == selfName)
                val id = stableId(sbn.packageName + "|" + conv + "|" + msgTime + "|" + msgText)
                if (loggedIds.containsKey(id)) continue
                loggedIds[id] = true

                val doc = hashMapOf<String, Any>(
                    "package" to sbn.packageName,
                    "app" to appName,
                    "title" to (title ?: conv),
                    "text" to msgText,
                    "conv" to conv,
                    "sender" to (if (outgoing) "You" else (sender ?: conv)),
                    "dir" to (if (outgoing) "out" else "in"),
                    "group" to isGroup,
                    "category" to (n.category ?: ""),
                    "time" to msgTime,
                    "ms" to true
                )
                if (mime != null) doc["mime"] = mime
                if (uri != null && (mime == null || mime.startsWith("image/"))) {
                    // Best effort: most apps only grant the system UI access to the photo.
                    val b64 = readImage(uri)?.let { encodeImage(it) }
                    if (b64 != null) {
                        deviceDoc().collection("notifImages").document(id)
                            .set(hashMapOf("image" to b64, "fmt" to "webp", "time" to msgTime))
                        doc["img"] = id
                    }
                }
                deviceDoc().collection("notifications").document(id).set(doc)
            }
        }
        return true
    }

    private fun senderName(m: Bundle): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            val p = m.getParcelable<android.app.Person>("sender_person")
            p?.name?.toString()?.trim()?.ifEmpty { null }?.let { return it }
        }
        return m.getCharSequence("sender")?.toString()?.trim()?.ifEmpty { null }
    }

    private fun selfName(extras: Bundle): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            val p = extras.getParcelable<android.app.Person>(Notification.EXTRA_MESSAGING_PERSON)
            p?.name?.toString()?.trim()?.ifEmpty { null }?.let { return it }
        }
        @Suppress("DEPRECATION")
        return extras.getCharSequence(Notification.EXTRA_SELF_DISPLAY_NAME)?.toString()?.trim()?.ifEmpty { null }
    }

    private val recentPlain = object : LinkedHashMap<String, Long>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?) = size > 500
    }

    // Social notifications about a PERSON (friend suggestion / request, new follower, tag, mention):
    // keep the notification's large icon - that's the person's profile picture.
    private val PERSON_RE = Regex("friend suggestion|friend request|people you may know|started following|follow request|wants to follow|tagged you|mentioned you|accepted your|sent you a", RegexOption.IGNORE_CASE)

    private fun largeIconBitmap(n: Notification): Bitmap? = try {
        val ic = n.getLargeIcon()
        val d = ic?.loadDrawable(this)
        when {
            d == null -> null
            d is android.graphics.drawable.BitmapDrawable && d.bitmap != null -> d.bitmap
            else -> {
                val w = d.intrinsicWidth.coerceIn(1, 256); val h = d.intrinsicHeight.coerceIn(1, 256)
                val b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                val c = android.graphics.Canvas(b); d.setBounds(0, 0, w, h); d.draw(c); b
            }
        }
    } catch (e: Exception) { null }

    private fun bigPicture(n: Notification): Bitmap? = try {
        @Suppress("DEPRECATION")
        n.extras?.getParcelable<Bitmap>(Notification.EXTRA_PICTURE)
    } catch (e: Exception) { null }

    private fun readImage(uri: Uri): Bitmap? = try {
        contentResolver.openInputStream(uri)?.use { input ->
            val opts = BitmapFactory.Options().apply { inSampleSize = 2 }
            BitmapFactory.decodeStream(input, null, opts)
        }
    } catch (e: Exception) { null }   // SecurityException when the app didn't share it

    /** Shrinks to 640px and WebP-encodes; null if it would still be too big for a doc. */
    private fun encodeImage(src: Bitmap): String? = try {
        val longest = maxOf(src.width, src.height)
        val bmp = if (longest > 640) {
            val s = 640f / longest
            Bitmap.createScaledBitmap(src, (src.width * s).toInt().coerceAtLeast(1),
                (src.height * s).toInt().coerceAtLeast(1), true)
        } else src
        val baos = ByteArrayOutputStream()
        @Suppress("DEPRECATION")
        val fmt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
            Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP
        bmp.compress(fmt, 65, baos)
        val bytes = baos.toByteArray()
        if (bytes.size > 700_000) null else Base64.encodeToString(bytes, Base64.NO_WRAP)
    } catch (e: Exception) { null }

    private fun stableId(key: String): String {
        val md = java.security.MessageDigest.getInstance("SHA-1")
        return md.digest(key.toByteArray()).joinToString("") { "%02x".format(it) }.take(28)
    }

    /** Human-readable app name for a package, cached. Falls back to the package name. */
    private fun appLabel(pkg: String): String {
        appNameCache[pkg]?.let { return it }
        val label = try {
            val pm = packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (e: Exception) { pkg }
        appNameCache[pkg] = label
        return label
    }

    /** A call notification is category CALL, or its text mentions a call. */
    private fun looksLikeCall(n: Notification): Boolean {
        if (n.category == Notification.CATEGORY_CALL) return true
        val t = allText(n)
        return t.contains("call") || t.contains("calling") || t.contains("ongoing") ||
            t.contains("incoming") || t.contains("video chat") || t.contains("voice chat")
    }

    /**
     * Voice vs video. Apps can put the word "video" in any of several notification fields —
     * the title, the body, the subtext, the big text, the ticker — so we scan them all. If
     * none says video, it's a voice call.
     */
    private fun mediaKind(n: Notification): String =
        if (allText(n).contains("video")) "video" else "voice"

    private fun direction(n: Notification): String {
        val t = allText(n)
        return when {
            t.contains("missed") -> "missed"
            t.contains("incoming") || t.contains("ringing") -> "incoming"
            t.contains("outgoing") || t.contains("calling") || t.contains("dialing") -> "outgoing"
            t.contains("ongoing") -> "ongoing"
            else -> "unknown"
        }
    }

    /** All readable text on a notification, lower-cased, so keyword checks don't miss a field. */
    private fun allText(n: Notification): String {
        val e = n.extras ?: return ""
        val sb = StringBuilder()
        for (k in listOf(
            Notification.EXTRA_TITLE, Notification.EXTRA_TEXT, Notification.EXTRA_SUB_TEXT,
            Notification.EXTRA_BIG_TEXT, Notification.EXTRA_INFO_TEXT, Notification.EXTRA_SUMMARY_TEXT
        )) {
            e.getCharSequence(k)?.let { sb.append(it).append(' ') }
        }
        e.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.forEach { sb.append(it).append(' ') }
        n.tickerText?.let { sb.append(it).append(' ') }
        return sb.toString().lowercase()
    }

    private fun text(n: Notification, key: String): String? =
        n.extras?.getCharSequence(key)?.toString()?.trim()?.ifEmpty { null }

    private fun deviceDoc() =
        db.collection("devices").document(Config.deviceId(this))

    private fun ensureSignedIn(onReady: () -> Unit) {
        if (auth.currentUser != null) { onReady(); return }
        auth.signInWithEmailAndPassword(Config.LOGIN_EMAIL, Config.LOGIN_PASSWORD)
            .addOnSuccessListener { onReady() }
    }
}

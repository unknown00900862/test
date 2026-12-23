package com.example.familysafety

import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import java.io.ByteArrayOutputStream
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * Shared screenshot upload. Compresses the bitmap to a 720px WebP and uploads it to Cloudflare R2
 * (via the fs-shots Worker), then writes a light Firestore meta doc under devices/{id}/screens
 * holding only the R2 id/URL + metadata, plus the hourly folder index.
 *
 * Why R2 instead of base64-in-Firestore: the dashboard grid then loads tiny CDN URLs and lazy-loads
 * thumbnails, so folders open fast even on mobile. Used by both the MediaProjection and
 * AccessibilityService captures.
 */
object ShotUploader {

    fun upload(
        context: Context,
        db: FirebaseFirestore,
        bitmap: Bitmap,
        instant: Boolean,
        category: String = "other",
        important: Boolean = false,
        deleteGroup: Long? = null,
        pkg: String? = null
    ) {
        if (FirebaseAuth.getInstance().currentUser == null) return

        // v1.40 write-budget guard: drop shots that add nothing (same screen as the last one,
        // a blank/black screen, the home launcher) and cap automatic shots per day, so one long
        // call or video can't use up the project's free 20,000-writes-a-day Firestore quota.
        // Manual "Capture now" (instant) and deletion-evidence shots (important) always go through.
        if (!instant && !important) {
            val verdict = ShotFilter.check(context, bitmap, pkg)
            if (verdict != null) { ShotFilter.noteSkipped(context, verdict); return }
        }

        @Suppress("DEPRECATION")
        val webpFormat = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
            Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP

        // One 720px WebP is uploaded; the dashboard lazy-loads it and sizes thumbnails on the fly.
        val full = scaleDown(bitmap, 720)
        val fullStream = ByteArrayOutputStream()
        full.compress(webpFormat, 72, fullStream)
        val bytes = fullStream.toByteArray()
        // Small thumbnail made now (the caller may recycle the bitmap) - used only if R2 fails.
        val thumbStream = ByteArrayOutputStream()
        scaleDown(bitmap, 240).compress(webpFormat, 60, thumbStream)
        val thumbBytes = thumbStream.toByteArray()

        val now = System.currentTimeMillis()
        val timeLabel = SimpleDateFormat("h:mm:ss a", Locale.US).format(Date(now))
        val type = if (instant) "instant" else "screenshot"
        val name = if (instant) "Instant $timeLabel" else timeLabel

        val cal = Calendar.getInstance()
        cal.timeInMillis = now
        cal.set(Calendar.MINUTE, 0); cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0)
        val hourStart = cal.timeInMillis
        val hourLabel = SimpleDateFormat("h a", Locale.US).format(Date(hourStart))
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(now))
        val dayLabel = SimpleDateFormat("EEE, MMM d yyyy", Locale.US).format(Date(now))

        val deviceRef = db.collection("devices").document(Config.deviceId(context))
        val shotRef = deviceRef.collection("screens").document()   // id reserved up front

        // Upload to Cloudflare R2 off the main thread, then write the Firestore meta doc. If R2
        // can't be reached (no network, service down) the screenshot is NOT lost: it is saved the
        // pre-v1.15 way (thumb in screens + full image in screenFull), which the dashboard shows
        // and the PC maintenance job later moves to R2. Firestore queues it while offline.
        Thread {
            var cldId = ""
            var cldUrl = ""
            // v1.51: screenshots go to Cloudflare R2.
            R2Store.upload(Config.deviceId(context), now, bytes)?.let { cldId = it.first; cldUrl = it.second }

            // v1.50: an ordinary automatic shot that reached R2 goes into the per-minute bundle
            // (1 write a minute however many shots). Capture-now, evidence shots and the
            // no-R2 fallback keep their own doc below.
            if (cldId.isNotEmpty() && !instant && !important && deleteGroup == null) {
                try {
                    ShotBuffer.add(context, now, hourStart, cldId, cldUrl, pkg, category, name)
                    HourIndex.bumpShot(context, hourStart, now)
                    ShotFilter.noteUploaded(context)
                } catch (e: Exception) {}
                return@Thread
            }

            try {
                val doc = hashMapOf<String, Any>(
                    "time" to now,
                    "name" to name,
                    "type" to type,
                    "hourStart" to hourStart,
                    "fmt" to "webp",
                    "category" to category
                )
                if (cldId.isNotEmpty()) {
                    doc["cldId"] = cldId
                    doc["cldUrl"] = cldUrl
                } else {
                    doc["thumb"] = Base64.encodeToString(thumbBytes, Base64.NO_WRAP)
                    doc["thumbFmt"] = "webp"
                    deviceRef.collection("screenFull").document(shotRef.id).set(
                        hashMapOf(
                            "image" to Base64.encodeToString(bytes, Base64.NO_WRAP),
                            "fmt" to "webp",
                            "time" to now
                        )
                    )
                }
                if (important) doc["important"] = true
                if (deleteGroup != null) doc["deleteGroup"] = deleteGroup
                // Foreground app at capture time, so the dashboard can show a chat's screenshots
                // next to that chat's notification history.
                if (!pkg.isNullOrEmpty()) doc["pkg"] = pkg
                shotRef.set(doc)

                // Hour folder count: batched (one write per hour per minute) instead of one per shot.
                HourIndex.bumpShot(context, hourStart, now)
                ShotFilter.noteUploaded(context)
            } catch (e: Exception) { /* Firestore write failed - nothing more we can do for this shot */ }
        }.start()
    }

    private fun scaleDown(src: Bitmap, maxDim: Int): Bitmap {
        val longest = maxOf(src.width, src.height)
        if (longest <= maxDim) return src
        val scale = maxDim.toFloat() / longest
        return Bitmap.createScaledBitmap(
            src, (src.width * scale).toInt(), (src.height * scale).toInt(), true
        )
    }
}

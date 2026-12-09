package com.example.familysafety

import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * Shared screenshot upload. Compresses the bitmap to a 720px WebP and uploads it to Cloudinary
 * (a free image CDN) with an UNSIGNED upload preset, then writes a light Firestore meta doc under
 * devices/{id}/screens holding only the Cloudinary id/URL + metadata, plus the hourly folder index.
 *
 * Why Cloudinary instead of base64-in-Firestore: the dashboard grid then loads tiny CDN URLs and
 * lazy-loads thumbnails (Cloudinary derives any size on the fly from the one uploaded image), so
 * folders open fast even on mobile. Used by both the MediaProjection and AccessibilityService captures.
 */
object ShotUploader {

    private const val CLD_CLOUD = "isytujm2"
    private const val CLD_PRESET = "familysafety"
    private const val CLD_UPLOAD_URL = "https://api.cloudinary.com/v1_1/$CLD_CLOUD/image/upload"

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

        @Suppress("DEPRECATION")
        val webpFormat = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
            Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP

        // One 720px WebP is uploaded; the dashboard derives smaller thumbnails from it via Cloudinary.
        val full = scaleDown(bitmap, 720)
        val fullStream = ByteArrayOutputStream()
        full.compress(webpFormat, 72, fullStream)
        val bytes = fullStream.toByteArray()
        // Small thumbnail made now (the caller may recycle the bitmap) - used only if Cloudinary fails.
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

        // Upload to Cloudinary off the main thread, then write the Firestore meta doc. If Cloudinary
        // can't be reached (no network, free-plan limit, service down) the screenshot is NOT lost: it is
        // saved the pre-v1.15 way (thumb in screens + full image in screenFull), which both dashboards
        // show and the PC maintenance job later moves to Cloudinary. Firestore queues it while offline.
        Thread {
            var cldId = ""
            var cldUrl = ""
            try {
                val dataUri = "data:image/webp;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
                val body = "upload_preset=" + URLEncoder.encode(CLD_PRESET, "UTF-8") +
                    "&file=" + URLEncoder.encode(dataUri, "UTF-8")
                val conn = (URL(CLD_UPLOAD_URL).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 30000
                    readTimeout = 60000
                    setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
                }
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val code = conn.responseCode
                val resp = (if (code in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader()?.use { it.readText() } ?: ""
                conn.disconnect()
                if (code in 200..299) {
                    val json = JSONObject(resp)
                    cldId = json.optString("public_id", "")
                    cldUrl = json.optString("secure_url", "")
                }
            } catch (e: Exception) { /* Cloudinary unreachable - fall back below */ }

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

                deviceRef.collection("hours").document(hourStart.toString()).set(
                    hashMapOf(
                        "hourStart" to hourStart,
                        "hourEnd" to hourStart + 3_600_000L,
                        "hourLabel" to hourLabel,
                        "day" to day,
                        "dayLabel" to dayLabel,
                        "lastTime" to now,
                        "count" to FieldValue.increment(1)
                    ),
                    SetOptions.merge()
                )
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

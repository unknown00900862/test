package com.example.familysafety

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.util.Log
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import java.io.ByteArrayOutputStream
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * Foreground service that captures the screen with MediaProjection and uploads a
 * JPEG screenshot every few minutes. The parent grants the one-time screen-capture
 * consent; Android shows a cast indicator the whole time it is active (by design).
 */
class ScreenService : Service() {

    companion object {
        // Set by MainActivity from the consent dialog result, then the service starts.
        var resultCode: Int = 0
        var resultData: Intent? = null

        private const val TAG = "ScreenService"

        // True while a projection is active. MonitorService watches this to show a
        // one-tap "resume" notification if capture was on but got killed.
        @Volatile var isCapturing = false

        // Default auto-capture interval. The parent can change it from the dashboard
        // (devices/{id}.captureIntervalMs); 0 turns periodic capture off.
        const val DEFAULT_INTERVAL_MS = 30_000L
    }

    private var retryCount = 0

    private var projection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private val handler = Handler(Looper.getMainLooper())

    // Periodic capture runs only while the screen is on, and pauses when it goes off.
    // The MediaProjection itself is kept alive the whole time, so no re-consent is needed.
    private var intervalMs = DEFAULT_INTERVAL_MS
    private var periodicEnabled = true
    private var screenOn = true
    private var settingsReg: com.google.firebase.firestore.ListenerRegistration? = null

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                    screenOn = true
                    Log.d(TAG, "screen ON — resuming capture")
                    scheduleNext(initial = true)
                }
                Intent.ACTION_SCREEN_OFF -> {
                    screenOn = false
                    Log.d(TAG, "screen OFF — pausing capture")
                    handler.removeCallbacks(screenshotRunnable)
                }
            }
        }
    }

    private var width = 0
    private var height = 0
    private var density = 0

    private val db by lazy { FirebaseFirestore.getInstance() }

    override fun onCreate() {
        super.onCreate()
        // After the process is killed the one-time screen-capture consent is gone.
        // A mediaProjection foreground service can't be (re)started without it — the
        // system throws a SecurityException — so stop cleanly here and let
        // MonitorService show the one-tap "resume" notification, instead of
        // crash-looping and taking the whole app (location included) down with it.
        if (resultData == null) {
            isCapturing = false
            stopSelf()
            return
        }
        startAsForeground()
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        screenOn = pm.isInteractive
        registerReceiver(screenReceiver, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        })
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (resultData == null) {
            // No consent (e.g. process was killed) — nothing we can capture.
            stopSelf()
            return START_NOT_STICKY
        }
        if (projection == null) {
            setupProjection()
        }
        // Don't let the system auto-restart this one after a kill: without the consent
        // token it can't capture anyway, and MonitorService shows the resume prompt.
        return START_NOT_STICKY
    }

    private fun startAsForeground() {
        val channelId = "screen_channel"
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(channelId, "Screen", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val n: Notification = NotificationCompat.Builder(this, channelId)
            .setContentTitle("Family Safety — screen")
            .setContentText("Screen snapshots are shared with your parent.")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(2, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(2, n)
        }
    }

    private fun setupProjection() {
        val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val data = resultData ?: return
        projection = mgr.getMediaProjection(resultCode, data)

        val metrics = DisplayMetrics()
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        @Suppress("DEPRECATION")
        wm.defaultDisplay.getRealMetrics(metrics)

        // Downscale to half size to save storage and bandwidth.
        width = metrics.widthPixels / 2
        height = metrics.heightPixels / 2
        density = metrics.densityDpi

        imageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)

        projection?.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { cleanup() }
        }, handler)

        virtualDisplay = projection?.createVirtualDisplay(
            "fs_screen", width, height, density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            imageReader!!.surface, null, handler
        )
        Log.d(TAG, "projection + virtual display ready ($width x $height)")
        isCapturing = true
        getSharedPreferences("fs_prefs", Context.MODE_PRIVATE)
            .edit().putBoolean("capture_was_on", true).apply()

        listenForCommands()
        listenForSettings()
        scheduleNext(initial = true)
    }

    /** Live-read the parent's auto-capture interval from the device document. */
    private fun listenForSettings() {
        val deviceId = Config.deviceId(this)
        settingsReg = db.collection("devices").document(deviceId)
            .addSnapshotListener { snap, _ ->
                if (snap == null) return@addSnapshotListener
                // Write-budget caps (read first, so they update even when the interval is absent).
                ShotFilter.dailyCap = (snap.getLong("dailyShotCap") ?: 0L).toInt()
                ShotFilter.intervalCap = (snap.getLong("intervalShotCap") ?: 0L).toInt()
                val v = snap.getLong("captureIntervalMs") ?: return@addSnapshotListener
                intervalMs = v
                periodicEnabled = v > 0
                Log.d(TAG, "auto-capture interval = $intervalMs ms (enabled=$periodicEnabled)")
                scheduleNext(initial = true)
            }
    }

    /** (Re)arm the periodic loop — only when the screen is on and auto-capture is enabled. */
    private fun scheduleNext(initial: Boolean) {
        handler.removeCallbacks(screenshotRunnable)
        if (projection == null || !screenOn || !periodicEnabled || intervalMs <= 0) return
        // Small delay so the virtual display has a fresh frame ready.
        handler.postDelayed(screenshotRunnable, if (initial) 1500L else intervalMs)
    }

    /** Listen for "Capture now" commands sent from the parent dashboard. */
    private fun listenForCommands() {
        val deviceId = Config.deviceId(this)
        db.collection("devices").document(deviceId).collection("commands")
            .whereEqualTo("done", false)
            .addSnapshotListener { snap, _ ->
                snap?.documents?.forEach { doc ->
                    if (doc.getString("type") == "burst") {
                        val count = (doc.getLong("count") ?: 12L).toInt()
                        val interval = doc.getLong("intervalMs") ?: 1000L
                        doc.reference.update("done", true)
                        Log.d(TAG, "burst command received: $count shots")
                        runBurst(count, interval)
                    }
                }
            }
    }

    /** Take a quick series of screenshots (an on-demand "recording"). */
    private fun runBurst(count: Int, intervalMs: Long) {
        var i = 0
        val r = object : Runnable {
            override fun run() {
                captureAndUpload(instant = true)
                i++
                if (i < count) handler.postDelayed(this, intervalMs)
            }
        }
        handler.post(r)
    }

    private val screenshotRunnable = object : Runnable {
        override fun run() {
            captureAndUpload()
            if (screenOn && periodicEnabled && intervalMs > 0) {
                handler.postDelayed(this, intervalMs)
            }
        }
    }

    private fun captureAndUpload(instant: Boolean = false) {
        val reader = imageReader ?: return
        val image: Image? = reader.acquireLatestImage()
        if (image == null) {
            // Frame not ready yet — retry a few times a short moment later.
            if (retryCount < 8) {
                retryCount++
                Log.d(TAG, "no frame yet, retry #$retryCount")
                handler.postDelayed({ captureAndUpload(instant) }, 800)
            }
            return
        }
        retryCount = 0
        try {
            uploadBitmap(imageToBitmap(image), instant)
        } catch (e: Exception) {
            Log.w(TAG, "capture failed", e)
        } finally {
            image.close()
        }
    }

    private fun imageToBitmap(image: Image): Bitmap {
        val plane = image.planes[0]
        val buffer = plane.buffer
        val pixelStride = plane.pixelStride
        val rowStride = plane.rowStride
        val rowPadding = rowStride - pixelStride * width
        val bmp = Bitmap.createBitmap(
            width + rowPadding / pixelStride, height, Bitmap.Config.ARGB_8888
        )
        bmp.copyPixelsFromBuffer(buffer)
        return Bitmap.createBitmap(bmp, 0, 0, width, height)
    }

    private fun uploadBitmap(bitmap: Bitmap, instant: Boolean) {
        if (FirebaseAuth.getInstance().currentUser == null) return

        // v1.47 write-budget guard (same filter the accessibility path uses): drop automatic
        // shots that add nothing — a blank/idle screen, the home launcher / lock screen, a
        // screen identical to the last one — and honour the daily + rolling per-interval caps.
        // No foreground package is available on this MediaProjection path, so pass null (home
        // detection by package is skipped, but blank / duplicate / caps still apply).
        if (!instant) {
            val verdict = ShotFilter.check(this, bitmap, null)
            if (verdict != null) { ShotFilter.noteSkipped(this, verdict); return }
        }

        // Shrink + compress so the image fits inside a Firestore document (free, no Storage).
        val scaled = scaleDown(bitmap, 720)
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 45, baos)
        val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)

        val now = System.currentTimeMillis()
        val timeLabel = SimpleDateFormat("h:mm:ss a", Locale.US).format(Date(now))
        val type = if (instant) "instant" else "screenshot"
        val name = if (instant) "Instant $timeLabel" else timeLabel

        // Hour bucket (device-local time) used to group screenshots into folders.
        val cal = Calendar.getInstance()
        cal.timeInMillis = now
        cal.set(Calendar.MINUTE, 0); cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0)
        val hourStart = cal.timeInMillis
        val hourLabel = SimpleDateFormat("h a", Locale.US).format(Date(hourStart))
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(now))
        val dayLabel = SimpleDateFormat("EEE, MMM d yyyy", Locale.US).format(Date(now))

        val deviceId = Config.deviceId(this)
        val deviceRef = db.collection("devices").document(deviceId)

        deviceRef.collection("screens").add(
            hashMapOf(
                "time" to now,
                "name" to name,
                "type" to type,
                "hourStart" to hourStart,
                "image" to b64
            )
        )
            .addOnSuccessListener {
                Log.d(TAG, "screenshot saved ($type, ${b64.length} chars)")
                if (!instant) ShotFilter.noteUploaded(this)
            }
            .addOnFailureListener { Log.w(TAG, "Firestore write failed", it) }

        // Folder index: one small doc per hour, with a running count of shots.
        deviceRef.collection("hours").document(hourStart.toString()).set(
            hashMapOf(
                "hourStart" to hourStart,
                "hourEnd" to hourStart + 3_600_000L,
                "hourLabel" to hourLabel,
                "day" to day,
                "dayLabel" to dayLabel,
                "lastTime" to now,
                "count" to com.google.firebase.firestore.FieldValue.increment(1)
            ),
            com.google.firebase.firestore.SetOptions.merge()
        )
    }

    /** Scale the longest side down to maxDim to keep the image small. */
    private fun scaleDown(src: Bitmap, maxDim: Int): Bitmap {
        val longest = maxOf(src.width, src.height)
        if (longest <= maxDim) return src
        val scale = maxDim.toFloat() / longest
        return Bitmap.createScaledBitmap(
            src, (src.width * scale).toInt(), (src.height * scale).toInt(), true
        )
    }

    private fun cleanup() {
        isCapturing = false
        handler.removeCallbacks(screenshotRunnable)
        virtualDisplay?.release()
        virtualDisplay = null
        imageReader?.close()
        imageReader = null
        projection?.stop()
        projection = null
    }

    override fun onDestroy() {
        super.onDestroy()
        try { unregisterReceiver(screenReceiver) } catch (e: Exception) {}
        settingsReg?.remove()
        cleanup()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

package com.example.familysafety

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Background microphone capture (v1.45) for two jobs, both of which record the mic, upload the clip,
 * then delete it from the phone:
 *
 *  • CALL   — started when a call begins (see MonitorService / CallNotificationListenerService) and
 *             stopped when it ends. Records the microphone for the whole call. On this hardware the
 *             OS only lets an app hear the far side through the speaker, so the near side (the child)
 *             is always captured and the far side only on speakerphone — a hard Android limit, not a
 *             bug. One file per call.
 *  • LIVE   — remote "listen now" from the dashboard. Records in short SEGMENT_MS pieces and uploads
 *             each one the instant it finishes, so the parent can play them back a few seconds behind
 *             live. "Record for N seconds" is the same thing with an automatic stop.
 *
 * Clips are written to the app's own private folder (filesDir/aud), which never appears in the
 * gallery or a file browser, and the file is deleted as soon as its upload is confirmed. Uploads go
 * to Cloudinary (audio = "video" resource); if that is unreachable or over quota, the clip falls
 * back to base64 chunks in Firestore so nothing is lost. A doc is written to devices/{id}/media so
 * the clip shows up in the dashboard's Audio & video / Listen views with full details + AI.
 */
class AudioCaptureService : Service() {

    companion object {
        /** Mirrors devices/{id}.callRecEnabled; set by MonitorService's settings listener. */
        @Volatile var callRecEnabled = false

        private const val CHANNEL = "audio_capture"
        private const val NOTIF_ID = 42
        private const val SEGMENT_MS = 15_000L
        private const val MAX_CALL_MS = 60L * 60 * 1000   // safety cap: 1 hour per call
        private const val CHUNK = 480_000                 // base64 fallback: ~0.5 MB raw per part

        const val ACTION_CALL_START = "call_start"
        const val ACTION_CALL_STOP = "call_stop"
        const val ACTION_LIVE_START = "live_start"
        const val ACTION_LIVE_STOP = "live_stop"
        const val EXTRA_LABEL = "label"       // who the call is with, when known
        const val EXTRA_KIND = "callKind"     // phone | app
        const val EXTRA_SECONDS = "seconds"   // live: auto-stop after N seconds (0 = until stopped)

        fun hasMicPermission(ctx: Context) =
            ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

        private fun send(ctx: Context, action: String, extras: (Intent) -> Unit = {}) {
            if (!hasMicPermission(ctx)) return
            val i = Intent(ctx, AudioCaptureService::class.java).setAction(action).also(extras)
            try { ContextCompat.startForegroundService(ctx, i) } catch (e: Exception) {}
        }

        fun startCall(ctx: Context, label: String?, kind: String) =
            send(ctx, ACTION_CALL_START) { it.putExtra(EXTRA_LABEL, label); it.putExtra(EXTRA_KIND, kind) }
        fun stopCall(ctx: Context) = send(ctx, ACTION_CALL_STOP)
        fun startLive(ctx: Context, seconds: Int) = send(ctx, ACTION_LIVE_START) { it.putExtra(EXTRA_SECONDS, seconds) }
        fun stopLive(ctx: Context) = send(ctx, ACTION_LIVE_STOP)
    }

    private val db by lazy { FirebaseFirestore.getInstance() }
    private val io = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())

    private var wakeLock: android.os.PowerManager.WakeLock? = null
    private var recorder: MediaRecorder? = null
    private var current: File? = null
    private var mode: String? = null              // "call" | "live"
    private var started = 0L
    private var label: String? = null
    private var callKind = "phone"
    private var session: String? = null
    private var seq = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        when (intent?.action) {
            ACTION_CALL_START -> {
                if (mode == null) {
                    label = intent.getStringExtra(EXTRA_LABEL)
                    callKind = intent.getStringExtra(EXTRA_KIND) ?: "phone"
                    beginContinuous("call")
                    handler.postDelayed({ if (mode == "call") stopAll(reupload = true) }, MAX_CALL_MS)
                }
            }
            ACTION_CALL_STOP -> if (mode == "call") stopAll(reupload = true) else stopSelfSafe()
            ACTION_LIVE_START -> {
                if (mode == null) {
                    session = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
                    seq = 0
                    setMicState("recording")
                    beginSegmented()
                    val secs = intent.getIntExtra(EXTRA_SECONDS, 0)
                    if (secs > 0) handler.postDelayed({ if (mode == "live") stopAll(reupload = true) }, secs * 1000L)
                }
            }
            ACTION_LIVE_STOP -> if (mode == "live") stopAll(reupload = true) else stopSelfSafe()
            else -> stopSelfSafe()
        }
        return START_NOT_STICKY
    }

    // ---- continuous (one file for the whole call) ----
    private fun beginContinuous(m: String) {
        mode = m                                  // set first: startRecorder() reads it for quality
        if (!startRecorder()) { mode = null; stopSelfSafe() }
    }

    // ---- segmented (live listen) ----
    private val segmentRunnable = object : Runnable {
        override fun run() {
            if (mode != "live") return
            rollSegment()
            handler.postDelayed(this, SEGMENT_MS)
        }
    }

    private fun beginSegmented() {
        mode = "live"
        if (!startRecorder()) { mode = null; setMicState("idle"); stopSelfSafe(); return }
        handler.postDelayed(segmentRunnable, SEGMENT_MS)
    }

    private fun rollSegment() {
        val done = stopRecorder() ?: return
        uploadAndDelete(done, "live", seq++)
        if (!startRecorder()) { stopAll(reupload = false) }
    }

    private fun stopAll(reupload: Boolean) {
        handler.removeCallbacksAndMessages(null)
        val done = stopRecorder()
        if (done != null && reupload) uploadAndDelete(done, mode ?: "call", seq)
        if (mode == "live") setMicState("idle")
        mode = null
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (e: Exception) {}
        stopSelfSafe()
    }

    // ---- recorder ----
    private fun startRecorder(): Boolean {
        return try {
            // PARTIAL_WAKE_LOCK keeps the CPU running so recording continues when the screen is off.
            // It never turns the screen on (that needs SCREEN_* flags, which we deliberately do not use).
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
                wakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "fs:aud").apply { setReferenceCounted(false) }
            }
            if (wakeLock?.isHeld != true) wakeLock?.acquire(MAX_CALL_MS + 60_000L)
            val dir = File(filesDir, "aud").apply { mkdirs(); File(this, ".nomedia").takeIf { !it.exists() }?.createNewFile() }
            val f = File(dir, "a_" + UUID.randomUUID().toString().substring(0, 8) + ".m4a")
            @Suppress("DEPRECATION")
            val r = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else MediaRecorder()
            val isCall = mode == "call"
            // VOICE_RECOGNITION keeps the raw mic signal (no aggressive noise-suppression / auto-gain
            // that would wipe out the faint far-side leak on an earpiece call); MIC otherwise. Both
            // pick up the room + the speaker, so a call on speakerphone catches both sides, and an
            // earpiece call catches the child plus whatever faint far-side audio leaks out — the
            // dashboard then boosts the volume and lets the AI pull words out of it.
            r.setAudioSource(if (isCall) MediaRecorder.AudioSource.VOICE_RECOGNITION else MediaRecorder.AudioSource.MIC)
            r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            r.setAudioChannels(1)
            // Calls recorded at higher quality so faint audio survives; live listening stays light.
            r.setAudioSamplingRate(if (isCall) 44_100 else 16_000)
            r.setAudioEncodingBitRate(if (isCall) 96_000 else 24_000)
            r.setOutputFile(f.absolutePath)
            r.prepare(); r.start()
            recorder = r; current = f; started = System.currentTimeMillis()
            true
        } catch (e: Exception) { recorder = null; current = null; false }
    }

    private fun stopRecorder(): File? {
        val r = recorder ?: return null
        val f = current
        recorder = null; current = null
        return try { r.stop(); r.release(); f } catch (e: Exception) { try { r.release() } catch (x: Exception) {}; null }
    }

    // ---- upload then delete the local file ----
    private fun uploadAndDelete(file: File, kind: String, index: Int) {
        if (!file.exists() || file.length() < 800L) { file.delete(); return }   // too short to matter
        val now = System.currentTimeMillis()
        val secs = ((now - started) / 1000).coerceAtLeast(1)
        io.execute {
            if (FirebaseAuth.getInstance().currentUser == null) { file.delete(); return@execute }
            val dev = db.collection("devices").document(Config.deviceId(this))
            val id = (if (kind == "live") "live_" + session + "_" + index else "call_" + now) + "_" + UUID.randomUUID().toString().substring(0, 6)
            val mediaRef = dev.collection("media").document(id)
            val base = hashMapOf<String, Any>(
                "kind" to "audio", "source" to kind, "fileName" to file.name,
                "ext" to "m4a", "mime" to "audio/mp4", "sizeBytes" to file.length(),
                "time" to now, "mtime" to now, "durationSec" to secs, "app" to if (kind == "call") "Call recording" else "Live mic"
            )
            if (kind == "call") { base["callWith"] = (label ?: ""); base["callKind"] = callKind }
            if (kind == "live") { base["session"] = (session ?: ""); base["seq"] = index }

            var ok = false
            try {
                val cld = MediaCloud.upload(this, file.inputStream(), file.length(), file.name)
                if (cld != null) {
                    mediaRef.set(HashMap(base).apply {
                        put("cldId", cld.first); put("cldUrl", cld.second); put("resourceType", "video")
                        put("storage", "cloudinary"); put("chunks", 0); put("uploadStatus", "uploaded")
                        put("verificationStatus", "verified"); put("completedAt", System.currentTimeMillis())
                    })
                    ok = true
                }
            } catch (e: Exception) {}

            if (!ok) ok = uploadChunks(mediaRef, base, file)   // Cloudinary down / over quota -> Firestore
            if (ok) file.delete()                              // leaves no copy on the phone
        }
    }

    /** Fallback: store the clip as base64 parts in Firestore (small for short mic clips). */
    private fun uploadChunks(mediaRef: com.google.firebase.firestore.DocumentReference, base: HashMap<String, Any>, file: File): Boolean {
        return try {
            val bytes = file.readBytes()
            var i = 0; var off = 0
            while (off < bytes.size) {
                val end = minOf(off + CHUNK, bytes.size)
                val b64 = Base64.encodeToString(bytes.copyOfRange(off, end), Base64.NO_WRAP)
                com.google.android.gms.tasks.Tasks.await(mediaRef.collection("parts").document(i.toString()).set(mapOf("i" to i, "b64" to b64)))
                off = end; i++
            }
            mediaRef.set(HashMap(base).apply {
                put("storage", "firestore"); put("chunks", i); put("uploadStatus", "uploaded")
                put("verificationStatus", "verified"); put("completedAt", System.currentTimeMillis())
            })
            true
        } catch (e: Exception) { false }
    }

    private fun setMicState(state: String) {
        try {
            db.collection("devices").document(Config.deviceId(this))
                .set(hashMapOf("micState" to state, "liveSession" to (session ?: ""), "micStateAt" to System.currentTimeMillis()) as Map<String, Any>,
                    com.google.firebase.firestore.SetOptions.merge())
        } catch (e: Exception) {}
    }

    private fun goForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // IMPORTANCE_MIN = silent, no heads-up, collapsed at the bottom of the shade with no
            // status-bar icon. This is the quietest a foreground-service notice can be; Android still
            // REQUIRES it for a microphone service and also shows its own green mic dot, and no app is
            // allowed to remove either. Generic text so it reads like the app's normal monitoring.
            val ch = NotificationChannel(CHANNEL, "Service", NotificationManager.IMPORTANCE_MIN)
            ch.setShowBadge(false); ch.setSound(null, null); ch.enableVibration(false); ch.enableLights(false)
            nm.createNotificationChannel(ch)
        }
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setContentTitle("Family Safety")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setSilent(true)
            .setOngoing(true)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 30)
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            else startForeground(NOTIF_ID, n)
        } catch (e: Exception) { try { startForeground(NOTIF_ID, n) } catch (x: Exception) {} }
    }

    private fun stopSelfSafe() {
        try { if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true) } catch (e: Exception) {}
        stopSelf()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        stopRecorder()?.let { it.delete() }
        if (mode == "live") setMicState("idle")
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (e: Exception) {}
        io.shutdown()
        super.onDestroy()
    }
}

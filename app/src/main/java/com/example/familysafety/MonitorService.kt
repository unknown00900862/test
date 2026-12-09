package com.example.familysafety

import android.Manifest
import android.app.Notification
import android.util.Log
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.SetOptions
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Always-on foreground service: sends location continuously and an app-usage
 * summary every 15 minutes to Firestore. Shows a permanent notification (required
 * and intentional — the phone's user can always see it is running).
 */
class MonitorService : Service() {

    private lateinit var fused: FusedLocationProviderClient
    private val db by lazy { FirebaseFirestore.getInstance() }
    private val auth by lazy { FirebaseAuth.getInstance() }
    private var lastActivityUpload = 0L
    private var lastCallLogUpload = 0L
    private var lastCleanup = 0L

    // Dedicated fast poll for the call log, so a call deleted on the phone is caught within
    // seconds instead of waiting for the ~1-minute location update. The read is local and
    // cheap and only writes to Firestore when a call is new or has just been deleted.
    private val handler = Handler(Looper.getMainLooper())
    private val callPollRunnable = object : Runnable {
        override fun run() {
            // Harden the heartbeat: this runnable re-posts ITSELF at the end of each tick,
            // so if any single poll step ever threw, the loop would die permanently and all
            // of call-log / health / contacts / media-scan would silently stop (the classic
            // "monitoring just stopped" symptom). The try/finally guarantees the next tick is
            // always scheduled no matter what one step does; a bad step is logged and skipped,
            // and the rest keep running on the following ticks.
            try {
                maybeUploadCallLog()
                maybeReportHealth()
                maybeSyncContacts()
                maybeScanMedia()
            } catch (t: Throwable) {
                Log.w("MonitorService", "poll tick failed; will retry next tick", t)
            } finally {
                handler.postDelayed(this, CALL_POLL_MS)
            }
        }
    }

    companion object {
        private const val CALL_POLL_MS = 30_000L
        // Address-book sync runs at most this often (it changes slowly).
        private const val CONTACTS_SYNC_MS = 6L * 60 * 60 * 1000
        // Scan WhatsApp/Telegram shared-media folders for new voice/video messages this often.
        private const val MEDIA_SCAN_MS = 120_000L
    }

    // Media-harvest settings (live-read from the device doc; parent can toggle from the dashboard).
    private var lastMediaScan = 0L
    private var mediaEnabled = true
    private var mediaIncludeVideo = true
    private var mediaVideoMaxMB = 8L
    private var mediaDeleteAfterUpload = false
    private var mediaSettingsListener: ListenerRegistration? = null
    private var mediaWatcher: MediaWatcher? = null   // real-time new-file trigger (falls back to the poll)


    // Parent-defined safe zones, kept in sync from Firestore.
    private data class Zone(val id: String, val name: String, val lat: Double, val lng: Double, val radius: Double)
    private var zones: List<Zone> = emptyList()
    private var zonesListener: ListenerRegistration? = null
    private var commandsListener: ListenerRegistration? = null

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            val loc = result.lastLocation ?: return
            // Same hardening as the poll loop: one failing step must not skip the rest or
            // leave later fixes unprocessed. The provider re-invokes this on every fix, so a
            // caught error just means that one fix's extra work is retried on the next fix.
            try {
                uploadLocation(loc.latitude, loc.longitude, loc.accuracy)
                maybeUploadActivity()
                maybeUploadCallLog()
                maybeReportHealth()
                maybeCleanup()
            } catch (t: Throwable) {
                Log.w("MonitorService", "location tick failed; will retry next fix", t)
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        SecurityLog.checkRestart(applicationContext)   // records a "restarted after being stopped" event if it had been killed
        fused = LocationServices.getFusedLocationProviderClient(this)
        startAsForeground()
        ensureSignedIn {
            startLocationUpdates()
            listenForZones()
            listenForCommands()
            listenForMediaSettings()
            // Real-time: trigger the existing scan the moment a new audio/video file appears.
            try { mediaWatcher = MediaWatcher(applicationContext) { scanMediaNow() }.also { it.start() } } catch (e: Exception) {}
            // Begin the fast call-log poll (every 30s) once signed in.
            handler.removeCallbacks(callPollRunnable)
            handler.postDelayed(callPollRunnable, 3_000L)
        }
    }


    /**
     * "Locate now" from the parent dashboard: the moment the command arrives, grab a fresh
     * high-accuracy fix and upload it, so the map jumps to the live position. The app is
     * already running, so this never interrupts normal monitoring.
     */
    private fun listenForCommands() {
        commandsListener?.remove()
        commandsListener = deviceDoc().collection("commands")
            .whereEqualTo("done", false)
            .addSnapshotListener { snap, _ ->
                if (snap == null) return@addSnapshotListener
                for (doc in snap.documents) {
                    if (doc.getString("type") == "locate") {
                        doc.reference.update("done", true)
                        locateNow()
                    }
                }
            }
    }

    private fun locateNow() {
        if (ContextCompat.checkSelfPermission(
                this, Manifest.permission.ACCESS_FINE_LOCATION
            ) != PackageManager.PERMISSION_GRANTED
        ) return
        fused.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, CancellationTokenSource().token)
            .addOnSuccessListener { loc ->
                if (loc != null) uploadLocation(loc.latitude, loc.longitude, loc.accuracy)
            }
    }

    /** Keep the local copy of the parent's safe zones up to date. */
    private fun listenForZones() {
        zonesListener?.remove()
        zonesListener = deviceDoc().collection("geofences")
            .addSnapshotListener { snap, _ ->
                if (snap == null) return@addSnapshotListener
                zones = snap.documents.mapNotNull { d ->
                    val lat = d.getDouble("lat") ?: return@mapNotNull null
                    val lng = d.getDouble("lng") ?: return@mapNotNull null
                    val radius = d.getDouble("radius") ?: 150.0
                    Zone(d.id, d.getString("name") ?: "Zone", lat, lng, radius)
                }
            }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // If the system kills us, restart.
        return START_STICKY
    }


    private fun buildNotification(): Notification {
        val channelId = "monitor_channel"
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId, "Family Safety", NotificationManager.IMPORTANCE_LOW
            )
            nm.createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, channelId)
            .setContentTitle("Family Safety is on")
            .setContentText("Location and activity are shared with your parent.")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .build()
    }

    private fun startAsForeground() {
        val notification = buildNotification()
        // Use the LOCATION foreground-service type only when location permission is actually held.
        // Otherwise (e.g. a boot/START_STICKY restart after the user revoked location) declaring the
        // location type throws SecurityException, and START_STICKY turns that into a crash-loop.
        // Starting without the type keeps the service alive (health, call logs, media); location
        // updates are already gated by their own permission check and stay off until granted.
        val hasLoc = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && hasLoc) {
                startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(1, notification)
            }
        } catch (e: Exception) {
            try { startForeground(1, notification) } catch (e2: Exception) { /* can't foreground; let the OS stop us cleanly */ }
        }
    }

    private fun ensureSignedIn(onReady: () -> Unit) {
        if (auth.currentUser != null) {
            onReady(); return
        }
        auth.signInWithEmailAndPassword(Config.LOGIN_EMAIL, Config.LOGIN_PASSWORD)
            .addOnSuccessListener { onReady() }
    }

    private fun startLocationUpdates() {
        if (ContextCompat.checkSelfPermission(
                this, Manifest.permission.ACCESS_FINE_LOCATION
            ) != PackageManager.PERMISSION_GRANTED
        ) return

        // One update per minute (balanced = good accuracy, easy on battery).
        val request = LocationRequest.Builder(
            Priority.PRIORITY_BALANCED_POWER_ACCURACY, 60_000L
        ).setMinUpdateIntervalMillis(30_000L).build()

        fused.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
    }

    private fun deviceDoc() =
        db.collection("devices").document(Config.deviceId(this))

    private fun uploadLocation(lat: Double, lng: Double, accuracy: Float) {
        val now = System.currentTimeMillis()
        deviceDoc().collection("locations").add(
            hashMapOf("lat" to lat, "lng" to lng, "accuracy" to accuracy, "time" to now)
        )
        // Keep a quick "latest" summary on the device document.
        deviceDoc().set(
            hashMapOf(
                "name" to Config.DEVICE_NAME,
                "lastSeen" to now,
                "lastLat" to lat,
                "lastLng" to lng,
                "lastAccuracy" to accuracy
            ),
            SetOptions.merge()
        )
        evaluateZones(lat, lng, now)
    }

    /**
     * Compare the current position against each safe zone and record an enter/leave
     * event the moment the state changes, so the parent's dashboard can show alerts.
     */
    private fun evaluateZones(lat: Double, lng: Double, now: Long) {
        if (zones.isEmpty()) return
        val prefs = getSharedPreferences("fs_geo", MODE_PRIVATE)
        val inside = mutableListOf<String>()
        for (z in zones) {
            val isIn = distanceMeters(lat, lng, z.lat, z.lng) <= z.radius
            if (isIn) inside.add(z.name)
            val key = "in_" + z.id
            val wasIn = prefs.getBoolean(key, false)
            if (isIn != wasIn) {
                prefs.edit().putBoolean(key, isIn).apply()
                deviceDoc().collection("geofenceEvents").add(
                    hashMapOf(
                        "zoneId" to z.id,
                        "zone" to z.name,
                        "type" to if (isIn) "enter" else "exit",
                        "time" to now,
                        "lat" to lat,
                        "lng" to lng
                    )
                )
            }
        }
        deviceDoc().set(hashMapOf("insideZones" to inside), SetOptions.merge())
    }

    /** Great-circle distance between two points, in metres. */
    private fun distanceMeters(lat1: Double, lng1: Double, lat2: Double, lng2: Double): Double {
        val r = 6371000.0
        val dLat = Math.toRadians(lat2 - lat1)
        val dLng = Math.toRadians(lng2 - lng1)
        val a = sin(dLat / 2) * sin(dLat / 2) +
            cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) *
            sin(dLng / 2) * sin(dLng / 2)
        return r * 2 * atan2(sqrt(a), sqrt(1 - a))
    }

    private fun maybeUploadActivity() {
        val now = System.currentTimeMillis()
        if (now - lastActivityUpload < 15 * 60 * 1000L) return
        lastActivityUpload = now
        uploadActivity()
    }

    private fun maybeUploadCallLog() {
        val now = System.currentTimeMillis()
        if (now - lastCallLogUpload < 25 * 1000L) return
        lastCallLogUpload = now
        uploadCallLog()
    }

    private var lastHealth = 0L
    private fun maybeReportHealth() {
        val now = System.currentTimeMillis()
        if (now - lastHealth < 120_000L) return
        lastHealth = now
        reportHealth()
    }

    /**
     * Report which capture subsystems are actually alive to devices/{id}.health, so the parent
     * dashboard can show a clear status instead of guessing from gaps in event-driven data
     * (notifications / call recordings only happen when something occurs).
     */
    private fun reportHealth() {
        val health = hashMapOf(
            "healthTime" to System.currentTimeMillis(),
            "accessibilityOn" to accessibilityEnabled(),
            "notifAccessOn" to notifAccessEnabled(),
            "filesAccessOn" to MediaHarvester.hasAccess()
        )
        deviceDoc().set(hashMapOf("health" to health) as Map<String, Any>, SetOptions.merge())

        // Security events: log any change since the last poll (de-duped inside SecurityLog), and
        // keep the heartbeat fresh so a later restart can tell how long the app was stopped.
        val ctx = applicationContext
        SecurityLog.noteAccessibility(ctx, accessibilityEnabled())
        SecurityLog.notePermission(ctx, "notif", notifAccessEnabled(), "Notification access")
        SecurityLog.notePermission(ctx, "files", MediaHarvester.hasAccess(), "All-files access")
        SecurityLog.heartbeat(ctx)
    }

    private fun accessibilityEnabled(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        val me = ComponentName(this, CaptureAccessibilityService::class.java)
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == me }
    }

    private fun notifAccessEnabled(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: return false
        val me = ComponentName(this, CallNotificationListenerService::class.java)
        return flat.split(':').any { ComponentName.unflattenFromString(it) == me }
    }

    /**
     * Uploads call-log entries (number, cached name, type, time, duration) to Firestore
     * under devices/{id}/callLogs, keyed by the call's start time, so the dashboard keeps
     * unlimited history. New rows are uploaded once; existing rows are never re-sent, so a
     * call the parent flagged "important" is never overwritten.
     *
     * It also DETECTS DELETION: we remember every call we've uploaded. On each pass we read
     * the phone's current call log; any call we uploaded before that is now MISSING from the
     * phone — yet newer than the oldest entry the phone still keeps (so it didn't just roll
     * off the end naturally) — was deleted on the phone. We keep that call on the dashboard
     * and mark it deleted=true with the time it vanished, preserving its number and duration,
     * so the parent still sees it with a clear "deleted from phone" indication.
     *
     * Needs READ_CALL_LOG. A call deleted before the next pass (< ~2 min) can't be seen at all.
     */
    private fun uploadCallLog() {
        if (ContextCompat.checkSelfPermission(
                this, Manifest.permission.READ_CALL_LOG
            ) != PackageManager.PERMISSION_GRANTED
        ) return

        val prefs = getSharedPreferences("fs_calls", MODE_PRIVATE)
        val since = prefs.getLong("last_call_date", 0L)
        // Dates (as doc-id strings) of every call we've already uploaded and not yet
        // seen deleted — the baseline we compare the phone against to spot deletions.
        val known = HashSet(prefs.getStringSet("known_dates", emptySet()) ?: emptySet())
        val cols = arrayOf(
            CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME,
            CallLog.Calls.TYPE, CallLog.Calls.DATE, CallLog.Calls.DURATION
        )
        val cursor = try {
            contentResolver.query(
                CallLog.Calls.CONTENT_URI, cols,
                null, null, CallLog.Calls.DATE + " DESC"
            )
        } catch (e: Exception) { return } ?: return

        val current = HashSet<String>()      // dates present on the phone right now
        var oldestCurrent = Long.MAX_VALUE    // oldest call the phone still keeps
        var maxDate = since
        var writes = 0
        var batch = db.batch()
        cursor.use { c ->
            val iNum = c.getColumnIndex(CallLog.Calls.NUMBER)
            val iName = c.getColumnIndex(CallLog.Calls.CACHED_NAME)
            val iType = c.getColumnIndex(CallLog.Calls.TYPE)
            val iDate = c.getColumnIndex(CallLog.Calls.DATE)
            val iDur = c.getColumnIndex(CallLog.Calls.DURATION)
            var scanned = 0
            while (c.moveToNext() && scanned < 2000) {
                val date = if (iDate >= 0) c.getLong(iDate) else continue
                scanned++
                current.add(date.toString())
                if (date < oldestCurrent) oldestCurrent = date

                // Only brand-new calls get written; anything already uploaded is left alone.
                if (date <= since) continue
                val number = if (iNum >= 0) c.getString(iNum) ?: "" else ""
                val name = if (iName >= 0) c.getString(iName) else null
                val typeInt = if (iType >= 0) c.getInt(iType) else 0
                val duration = if (iDur >= 0) c.getLong(iDur) else 0L
                val type = when (typeInt) {
                    CallLog.Calls.INCOMING_TYPE -> "incoming"
                    CallLog.Calls.OUTGOING_TYPE -> "outgoing"
                    CallLog.Calls.MISSED_TYPE -> "missed"
                    CallLog.Calls.REJECTED_TYPE -> "rejected"
                    CallLog.Calls.BLOCKED_TYPE -> "rejected"
                    else -> "other"
                }
                val doc = deviceDoc().collection("callLogs").document(date.toString())
                val data = hashMapOf(
                    "number" to number,
                    "name" to (name ?: ""),
                    "type" to type,
                    "time" to date,
                    "duration" to duration,
                    "deleted" to false
                )
                batch.set(doc, data, SetOptions.merge())
                if (date > maxDate) maxDate = date
                writes++
                if (writes % 400 == 0) { batch.commit(); batch = db.batch() }
            }
        }

        // Deletion detection: a call we knew about that's gone from the phone now, but that
        // is newer than the oldest call the phone still holds, was deleted on purpose
        // (not trimmed away by the OS keeping only the most recent calls).
        if (oldestCurrent != Long.MAX_VALUE) {
            val deletedNow = System.currentTimeMillis()
            for (d in known) {
                if (current.contains(d)) continue
                val t = d.toLongOrNull() ?: continue
                if (t < oldestCurrent) continue  // rolled off the end naturally — leave as-is
                batch.set(
                    deviceDoc().collection("callLogs").document(d),
                    hashMapOf("deleted" to true, "deletedAt" to deletedNow) as Map<String, Any>,
                    SetOptions.merge()
                )
                writes++
                if (writes % 400 == 0) { batch.commit(); batch = db.batch() }
            }
        }

        if (writes > 0) batch.commit()
        // Baseline for next time = whatever the phone shows now. Calls that rolled off or
        // were flagged deleted drop out, so we never re-flag them.
        prefs.edit()
            .putLong("last_call_date", maxDate)
            .putStringSet("known_dates", current)
            .apply()
    }

    private fun maybeCleanup() {
        val now = System.currentTimeMillis()
        if (now - lastCleanup < 12 * 60 * 60 * 1000L) return
        lastCleanup = now
        cleanupOldShots()
    }

    /**
     * Deletes screenshots older than 7 days so the free Firestore storage never fills up.
     * Anything the parent flagged "important" — an individual screenshot, a whole hour folder,
     * or a whole day — is always kept. Runs at most twice a day while the service is alive and
     * pages through old shots with a cursor, so it still reaches deletable shots that sit behind
     * kept (important) ones.
     */
    private fun cleanupOldShots() {
        val now = System.currentTimeMillis()
        val cutoffReels = now - 2L * 24 * 60 * 60 * 1000   // reels/videos: keep 2 days
        val cutoffOther = now - 7L * 24 * 60 * 60 * 1000   // everything else: keep 7 days
        val dev = deviceDoc()
        dev.collection("hours").whereEqualTo("important", true).get()
            .addOnSuccessListener { hs ->
                val impHours = hs.documents.mapNotNull { it.getLong("hourStart") }.toHashSet()
                dev.collection("flags").get()
                    .addOnSuccessListener { fs ->
                        val impDays = fs.documents
                            .filter { it.getBoolean("important") == true && it.id.startsWith("day_") }
                            .map { it.id.substring(4) }.toHashSet()
                        deleteOldShotPage(cutoffReels, cutoffOther, impHours, impDays, null, 0)
                    }
                    .addOnFailureListener { deleteOldShotPage(cutoffReels, cutoffOther, impHours, HashSet(), null, 0) }
            }
    }

    private fun deleteOldShotPage(
        cutoffReels: Long,
        cutoffOther: Long,
        impHours: HashSet<Long>,
        impDays: HashSet<String>,
        startAfter: DocumentSnapshot?,
        pagesDone: Int
    ) {
        if (pagesDone >= 50) return   // safety cap: at most ~15k shots per run
        val dev = deviceDoc()
        // Query everything past the 2-day mark; decide per shot whether it's actually due.
        var q = dev.collection("screens")
            .whereLessThan("time", cutoffReels)
            .orderBy("time")
            .limit(300)
        if (startAfter != null) q = q.startAfter(startAfter)
        q.get().addOnSuccessListener { snap ->
            if (snap.isEmpty) return@addOnSuccessListener
            val dayFmt = SimpleDateFormat("yyyy-MM-dd", Locale.US)
            val batch = db.batch()
            val hourDec = HashMap<Long, Int>()
            var n = 0
            for (d in snap.documents) {
                if (d.getBoolean("important") == true) continue
                val hourStart = d.getLong("hourStart") ?: 0L
                if (impHours.contains(hourStart)) continue
                val t = d.getLong("time") ?: 0L
                if (impDays.contains(dayFmt.format(Date(t)))) continue
                val cat = d.getString("category") ?: "other"
                val isReel = cat == "reel" || cat == "video"
                // Reels/videos go at 2 days; anything else only once it passes 7 days.
                if (!isReel && t >= cutoffOther) continue
                batch.delete(d.reference)
                hourDec[hourStart] = (hourDec[hourStart] ?: 0) + 1
                n++
            }
            val more = snap.size() >= 300
            val last = snap.documents.last()
            val next = { if (more) deleteOldShotPage(cutoffReels, cutoffOther, impHours, impDays, last, pagesDone + 1) }
            if (n > 0) {
                batch.commit().addOnSuccessListener {
                    for ((hs, c) in hourDec) {
                        dev.collection("hours").document(hs.toString())
                            .update("count", FieldValue.increment(-c.toLong()))
                    }
                    next()
                }.addOnFailureListener { next() }
            } else {
                next()   // whole page was protected — keep paging past it with the cursor
            }
        }
    }

    private fun uploadActivity() {
        val usm = getSystemService(USAGE_STATS_SERVICE) as UsageStatsManager
        val end = System.currentTimeMillis()
        val pm = packageManager

        // Start of today (local midnight) so sessions cover "today".
        val cal = java.util.Calendar.getInstance().apply {
            set(java.util.Calendar.HOUR_OF_DAY, 0)
            set(java.util.Calendar.MINUTE, 0)
            set(java.util.Calendar.SECOND, 0)
            set(java.util.Calendar.MILLISECOND, 0)
        }
        val dayStart = cal.timeInMillis

        fun labelOf(pkg: String): String = try {
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (e: Exception) { pkg }

        // --- Daily totals (kept for the usage bar chart) ---
        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, dayStart, end)
        val apps = (stats ?: emptyList()).filter { it.totalTimeInForeground > 0 }
            .sortedByDescending { it.totalTimeInForeground }
            .take(20)
            .map { s ->
                hashMapOf(
                    "package" to s.packageName,
                    "app" to labelOf(s.packageName),
                    "minutes" to (s.totalTimeInForeground / 60000)
                )
            }

        // --- Per-app sessions with real start/end times (from usage events) ---
        val sessions = buildSessions(usm, dayStart, end, ::labelOf)

        deviceDoc().collection("activity").add(
            hashMapOf(
                "time" to end,
                "dayStart" to dayStart,
                "apps" to apps,
                "sessions" to sessions
            )
        )
    }

    /**
     * Reconstructs foreground sessions ("WhatsApp 2:15–2:40") from the OS usage-event
     * stream. Only works from install forward — Android keeps limited event history.
     */
    private fun buildSessions(
        usm: UsageStatsManager,
        start: Long,
        end: Long,
        labelOf: (String) -> String
    ): List<HashMap<String, Any>> {
        val sessions = ArrayList<HashMap<String, Any>>()
        val openAt = HashMap<String, Long>()
        try {
            val events = usm.queryEvents(start, end)
            val ev = UsageEvents.Event()
            while (events.hasNextEvent()) {
                events.getNextEvent(ev)
                val pkg = ev.packageName ?: continue
                when (ev.eventType) {
                    UsageEvents.Event.MOVE_TO_FOREGROUND ->
                        if (!openAt.containsKey(pkg)) openAt[pkg] = ev.timeStamp
                    UsageEvents.Event.MOVE_TO_BACKGROUND -> {
                        val s = openAt.remove(pkg) ?: continue
                        addSession(sessions, pkg, s, ev.timeStamp, labelOf)
                    }
                }
            }
            // Apps still in the foreground at query time: close them at "end".
            for ((pkg, s) in openAt) addSession(sessions, pkg, s, end, labelOf)
        } catch (e: Exception) {
            return emptyList()
        }
        // Most recent first, cap the list.
        return sessions.sortedByDescending { it["start"] as Long }.take(60)
    }

    private fun addSession(
        out: ArrayList<HashMap<String, Any>>,
        pkg: String,
        start: Long,
        end: Long,
        labelOf: (String) -> String
    ) {
        if (end <= start) return
        // Skip blips under 30 seconds to keep the list readable.
        if (end - start < 30_000L) return
        out.add(
            hashMapOf(
                "package" to pkg,
                "app" to labelOf(pkg),
                "start" to start,
                "end" to end,
                "minutes" to ((end - start) / 60000)
            )
        )
    }

    // ===================== Contact book sync (READ_CONTACTS) =====================
    /**
     * Mirrors the phone's address book to Firestore under devices/{id}/contacts so the
     * dashboard shows real names + numbers and a reliable name-change history. Gated by the
     * READ_CONTACTS permission and self-throttled to CONTACTS_SYNC_MS; the first poll after
     * start runs it once. This is the same visible monitoring posture as everything else —
     * the permanent "Family Safety is on" notice stays up; nothing here is hidden.
     *
     * Only new or CHANGED contacts are written (a per-contact signature is remembered in
     * SharedPrefs), so a steady address book costs nothing. Each change appends a versioned
     * details snapshot and, when the saved name differs from last time, a nameHistory entry —
     * so "John -> David" is preserved instead of overwritten.
     */
    /** Keep media-capture settings in sync from the device doc (parent toggles in the dashboard). */
    private fun listenForMediaSettings() {
        mediaSettingsListener?.remove()
        mediaSettingsListener = deviceDoc().addSnapshotListener { snap, _ ->
            if (snap == null || !snap.exists()) return@addSnapshotListener
            mediaEnabled = snap.getBoolean("mediaCaptureEnabled") ?: true
            mediaIncludeVideo = snap.getBoolean("mediaIncludeVideo") ?: true
            mediaVideoMaxMB = snap.getLong("mediaVideoMaxMB") ?: 8L
            mediaDeleteAfterUpload = snap.getBoolean("mediaDeleteAfterUpload") ?: false
        }
    }

    /** Periodically scan WhatsApp/Telegram shared-media folders for new voice/video messages. */
    private fun maybeScanMedia() {
        val now = System.currentTimeMillis()
        if (now - lastMediaScan < MEDIA_SCAN_MS) return
        // Run whenever media capture is on — the harvester scans built-in folders (needs All-Files-
        // Access) AND any user-selected SAF folders (need no extra permission), so don't gate on
        // All-Files-Access here.
        if (!mediaEnabled) return
        lastMediaScan = now
        try {
            MediaHarvester.scan(this, db, mediaIncludeVideo, mediaVideoMaxMB * 1024L * 1024L, mediaDeleteAfterUpload)
        } catch (e: Exception) { /* best effort */ }
    }

    /** Real-time trigger from MediaWatcher: run the SAME scan immediately (bypassing the poll
     *  throttle). MediaHarvester's own 'scanning' guard prevents overlap; dedup prevents re-uploads. */
    private fun scanMediaNow() {
        if (!mediaEnabled) return
        lastMediaScan = System.currentTimeMillis()
        try {
            MediaHarvester.scan(this, db, mediaIncludeVideo, mediaVideoMaxMB * 1024L * 1024L, mediaDeleteAfterUpload)
        } catch (e: Exception) { /* best effort */ }
    }

    private fun maybeSyncContacts() {
        val now = System.currentTimeMillis()
        val prefs = getSharedPreferences("fs_contacts", MODE_PRIVATE)
        if (now - prefs.getLong("last_sync", 0L) < CONTACTS_SYNC_MS) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CONTACTS)
            != PackageManager.PERMISSION_GRANTED) return
        prefs.edit().putLong("last_sync", now).apply()
        try { syncContacts(prefs, now) } catch (e: Exception) { /* best effort */ }
    }

    private class AddrContact(var name: String) { val numbers = LinkedHashSet<String>() }

    private fun syncContacts(prefs: android.content.SharedPreferences, now: Long) {
        val map = HashMap<String, AddrContact>()
        val cursor = contentResolver.query(
            ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
            arrayOf(
                ContactsContract.CommonDataKinds.Phone.LOOKUP_KEY,
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER
            ),
            null, null, null
        ) ?: return
        cursor.use { c ->
            val iKey = c.getColumnIndex(ContactsContract.CommonDataKinds.Phone.LOOKUP_KEY)
            val iName = c.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
            val iNum = c.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
            var scanned = 0
            while (c.moveToNext() && scanned < 5000) {
                scanned++
                val key = (if (iKey >= 0) c.getString(iKey) else null) ?: continue
                val name = (if (iName >= 0) c.getString(iName) else null)?.trim().orEmpty()
                val num = (if (iNum >= 0) c.getString(iNum) else null)?.trim().orEmpty()
                val e = map.getOrPut(key) { AddrContact(name) }
                if (e.name.isEmpty() && name.isNotEmpty()) e.name = name
                if (num.isNotEmpty()) e.numbers.add(num)
            }
        }
        if (map.isEmpty()) return

        val dev = deviceDoc()
        for ((key, c) in map) {
            val nums = c.numbers.toList()
            val sig = c.name + "|" + nums.sorted().joinToString(",")
            val pKey = "c_" + stableContactId(key)
            if (prefs.getString(pKey, null) == sig) continue   // unchanged since last sync
            val isNew = !prefs.contains(pKey)
            val prevName = prefs.getString(pKey + "_n", null)

            val docId = stableContactId(key)
            val ref = dev.collection("contacts").document(docId)
            val data = hashMapOf(
                "lookupKey" to key,
                "displayName" to c.name,
                "numbers" to nums,
                "source" to "address_book",
                "updatedAt" to now
            )
            if (isNew) data["firstSeen"] = now
            ref.set(data, SetOptions.merge())
            ref.collection("details").add(
                hashMapOf("snapshotAt" to now, "displayName" to c.name, "numbers" to nums)
            )
            when {
                // First time we see this contact: seed its original name.
                isNew && c.name.isNotEmpty() ->
                    ref.collection("nameHistory").add(
                        hashMapOf("name" to c.name, "changedAt" to now, "source" to "address_book")
                    )
                // Saved name changed: record the rename.
                prevName != null && prevName != c.name && c.name.isNotEmpty() ->
                    ref.collection("nameHistory").add(
                        hashMapOf("name" to c.name, "previousName" to prevName,
                            "changedAt" to now, "source" to "address_book")
                    )
            }
            val ed = prefs.edit().putString(pKey, sig)
            if (c.name.isNotEmpty()) ed.putString(pKey + "_n", c.name)
            ed.apply()
        }
    }

    private fun stableContactId(key: String): String {
        val md = java.security.MessageDigest.getInstance("SHA-1")
        return md.digest(key.toByteArray()).joinToString("") { "%02x".format(it) }.take(28)
    }

    override fun onDestroy() {
        super.onDestroy()
        fused.removeLocationUpdates(locationCallback)
        handler.removeCallbacks(callPollRunnable)
        zonesListener?.remove()
        commandsListener?.remove()
        mediaSettingsListener?.remove()
        try { mediaWatcher?.stop() } catch (e: Exception) {}
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

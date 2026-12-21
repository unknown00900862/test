package com.example.familysafety

import android.content.Context
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Batched writes to the hourly folder index (devices/{id}/hours/{hourStart}).
 *
 * Before v1.40 every screenshot AND every captured text event did its own `hours` write, which
 * doubled the Firestore write count. The free Spark plan allows only 20,000 writes a day for the
 * whole project; with three phones this was being used up by mid-afternoon, after which Firestore
 * rejected EVERY write (no new screenshots, chats or calls, and dashboard deletes hung).
 *
 * Now increments are added up in memory and flushed as ONE merge write per hour every
 * [FLUSH_MS] (or right away when the hour changes). If the app is killed we can lose up to a
 * minute of counts; the dashboard already repairs a drifted hour count when the folder is opened.
 */
object HourIndex {
    private const val FLUSH_MS = 60_000L

    private class Pending(val hourStart: Long, var lastTime: Long) {
        var shots = 0L
        var events = 0L
    }

    private val pending = HashMap<Long, Pending>()
    private val exec = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var started = false
    @Volatile private var appCtx: Context? = null

    private fun ensureStarted(context: Context) {
        if (appCtx == null) appCtx = context.applicationContext
        if (started) return
        synchronized(this) {
            if (started) return
            started = true
            exec.scheduleWithFixedDelay({ flush() }, FLUSH_MS, FLUSH_MS, TimeUnit.MILLISECONDS)
        }
    }

    fun bumpShot(context: Context, hourStart: Long, time: Long) = bump(context, hourStart, time, shot = true)
    fun bumpEvent(context: Context, hourStart: Long, time: Long) = bump(context, hourStart, time, shot = false)

    private fun bump(context: Context, hourStart: Long, time: Long, shot: Boolean) {
        ensureStarted(context)
        var hourChanged = false
        synchronized(pending) {
            if (pending.isNotEmpty() && !pending.containsKey(hourStart)) hourChanged = true
            val p = pending.getOrPut(hourStart) { Pending(hourStart, time) }
            if (shot) p.shots++ else p.events++
            if (time > p.lastTime) p.lastTime = time
        }
        // A new hour started: write the finished hour now so its folder total is final.
        if (hourChanged) exec.execute { flush() }
    }

    fun flush() {
        val ctx = appCtx ?: return
        val items: List<Pending>
        synchronized(pending) {
            if (pending.isEmpty()) return
            items = pending.values.toList()
            pending.clear()
        }
        val db = FirebaseFirestore.getInstance()
        val dev = db.collection("devices").document(Config.deviceId(ctx))
        for (p in items) {
            val data = hashMapOf<String, Any>(
                "hourStart" to p.hourStart,
                "hourEnd" to p.hourStart + 3_600_000L,
                "hourLabel" to SimpleDateFormat("h a", Locale.US).format(Date(p.hourStart)),
                "day" to SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(p.hourStart)),
                "dayLabel" to SimpleDateFormat("EEE, MMM d yyyy", Locale.US).format(Date(p.hourStart)),
                "lastTime" to p.lastTime
            )
            if (p.shots > 0) data["count"] = FieldValue.increment(p.shots)
            if (p.events > 0) data["eventCount"] = FieldValue.increment(p.events)
            try {
                dev.collection("hours").document(p.hourStart.toString()).set(data, SetOptions.merge())
            } catch (e: Exception) { /* queued offline by Firestore; nothing else to do */ }
        }
    }
}

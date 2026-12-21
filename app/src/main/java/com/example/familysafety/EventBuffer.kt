package com.example.familysafety

import android.content.Context
import com.google.firebase.firestore.FirebaseFirestore
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Bundles text captures (links / taps / on-screen messages) into ONE Firestore document per
 * minute, stored in the SAME devices/{id}/events collection (marked by its `items` array, so no new
 * collection / security rule is needed):
 *   time      = first item's time (for range queries)   timeEnd = last item's time
 *   hourStart, day                                       n = item count
 *   convs     = distinct chat names (array-contains queries by conversation)
 *   items     = [{k, t, type, text, url?, pkg?, category, conv?, dir?}]
 *
 * Before v1.41 every capture was its own document = its own write (thousands a day per phone),
 * which helped exhaust the free plan's 20,000 writes/day. Now it is ~1 write a minute at most.
 *
 * Crash-safe: each item is also appended to a small local file and only removed after its batch
 * was handed to Firestore (whose own offline queue then keeps it until the server accepts it -
 * including across a day when the write quota is used up).
 */
object EventBuffer {
    private const val FLUSH_MS = 60_000L
    private const val MAX_ITEMS = 250
    private const val FILE = "pending_events.jsonl"

    private val items = ArrayList<JSONObject>()
    private val exec = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var appCtx: Context? = null
    @Volatile private var started = false

    private fun file(): File? = appCtx?.let { File(it.filesDir, FILE) }

    private fun ensureStarted(context: Context) {
        if (started) return
        synchronized(this) {
            if (started) return
            appCtx = context.applicationContext
            started = true
            // Items left over from a killed process: load them so they go out with the next batch.
            try {
                file()?.takeIf { it.exists() }?.readLines()?.forEach { line ->
                    if (line.isNotBlank()) try { items.add(JSONObject(line)) } catch (e: Exception) {}
                }
            } catch (e: Exception) {}
            exec.scheduleWithFixedDelay({ flush() }, FLUSH_MS, FLUSH_MS, TimeUnit.MILLISECONDS)
        }
    }

    fun add(context: Context, item: JSONObject) {
        ensureStarted(context)
        item.put("k", UUID.randomUUID().toString().substring(0, 8))
        var full = false
        synchronized(items) {
            items.add(item)
            try { file()?.appendText(item.toString() + "\n") } catch (e: Exception) {}
            full = items.size >= MAX_ITEMS
        }
        if (full) exec.execute { flush() }
    }

    fun flush() {
        val ctx = appCtx ?: return
        val batch: List<JSONObject>
        synchronized(items) {
            if (items.isEmpty()) return
            batch = ArrayList(items)
            items.clear()
            try { file()?.writeText("") } catch (e: Exception) {}
        }
        val first = batch.minOf { it.optLong("t") }
        val last = batch.maxOf { it.optLong("t") }
        val hourStart = first - first % 3_600_000L   // UTC hour; dashboard uses `time`, not this, for grouping
        val list = batch.map { toMap(it) }
        val convs = batch.mapNotNull { it.optString("conv").takeIf { c -> c.isNotEmpty() } }.distinct()
        val doc = hashMapOf<String, Any>(
            "time" to first,
            "timeEnd" to last,
            "hourStart" to hourStart,
            "day" to SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(first)),
            "n" to batch.size,
            "batch" to true,
            "convs" to convs,
            "items" to list
        )
        try {
            FirebaseFirestore.getInstance().collection("devices").document(Config.deviceId(ctx))
                .collection("events").document("b" + first.toString() + "_" + UUID.randomUUID().toString().substring(0, 6))
                .set(doc)
        } catch (e: Exception) {
            // Couldn't even queue it: put the items back for the next attempt.
            synchronized(items) {
                items.addAll(0, batch)
                try { file()?.writeText(items.joinToString("") { it.toString() + "\n" }) } catch (x: Exception) {}
            }
        }
    }

    private fun toMap(o: JSONObject): Map<String, Any> {
        val m = HashMap<String, Any>()
        val keys = o.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            when (val v = o.get(k)) {
                is Int -> m[k] = v.toLong()
                is Long, is String, is Boolean, is Double -> m[k] = v
                else -> m[k] = v.toString()
            }
        }
        return m
    }
}

package com.example.familysafety

import android.content.Context
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.Query
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Bundles automatic screenshots into ONE Firestore document per minute (v1.50), stored in the
 * SAME devices/{id}/screens collection (so no new collection / security rule is needed):
 *   time = first shot's time    timeEnd = last shot's time    hourStart (LOCAL hour, same as the
 *   hours folder index)  day   n = shot count   batch = true   important = any item ⭐
 *   items = [{k, t, cldId, cldUrl, pkg?, category, type, name, important?, deleteGroup?}]
 *
 * Before v1.50 every screenshot was its own document = its own write, so the number of
 * screenshots decided how fast the free plan's 20,000 writes/day ran out (and a blocked day's
 * backlog then ate the next day too). Now screenshots cost at most ~1 write a minute per phone
 * (≤1,440/day) however many are taken. The image itself is already on Cloudinary.
 *
 * A bundle never spans two hours (flush splits by hour) so hour-folder queries stay exact.
 * "Capture now", deletion-evidence shots and the no-Cloudinary fallback still write their own doc.
 *
 * Crash-safe like EventBuffer: each item is appended to a local file and only cleared after its
 * bundle was handed to Firestore (whose offline queue keeps it until the server accepts it).
 */
object ShotBuffer {
    private const val FLUSH_MS = 60_000L
    private const val MAX_ITEMS = 300          // ~250 bytes each -> well under Firestore's 1 MB doc limit
    private const val FILE = "pending_shots.jsonl"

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
            try {
                file()?.takeIf { it.exists() }?.readLines()?.forEach { line ->
                    if (line.isNotBlank()) try { items.add(JSONObject(line)) } catch (e: Exception) {}
                }
            } catch (e: Exception) {}
            exec.scheduleWithFixedDelay({ flush() }, FLUSH_MS, FLUSH_MS, TimeUnit.MILLISECONDS)
        }
    }

    /** Queue one uploaded screenshot. hourStart = local hour start (matches the hours index). */
    fun add(context: Context, t: Long, hourStart: Long, cldId: String, cldUrl: String,
            pkg: String?, category: String, name: String) {
        ensureStarted(context)
        val o = JSONObject()
            .put("k", UUID.randomUUID().toString().substring(0, 8))
            .put("t", t).put("hs", hourStart)
            .put("cldId", cldId).put("cldUrl", cldUrl)
            .put("category", category).put("type", "screenshot").put("name", name)
        if (!pkg.isNullOrEmpty()) o.put("pkg", pkg)
        var full = false
        synchronized(items) {
            items.add(o)
            try { file()?.appendText(o.toString() + "\n") } catch (e: Exception) {}
            full = items.size >= MAX_ITEMS
        }
        if (full) exec.execute { flush() }
    }

    /**
     * A delete tap was seen: flag the n most recent screenshots as ⭐ evidence with this group id.
     * Not-yet-flushed ones are flagged in memory; the rest are flagged inside their stored doc
     * (bundle items or an old single doc).
     */
    fun markRecent(context: Context, db: FirebaseFirestore, n: Int, groupId: Long) {
        ensureStarted(context)
        var left = n
        synchronized(items) {
            for (o in items.sortedByDescending { it.optLong("t") }) {
                if (left <= 0) break
                o.put("important", true).put("deleteGroup", groupId); left--
            }
            try { file()?.writeText(items.joinToString("") { it.toString() + "\n" }) } catch (e: Exception) {}
        }
        if (left <= 0) return
        db.collection("devices").document(Config.deviceId(context)).collection("screens")
            .orderBy("time", Query.Direction.DESCENDING).limit(left.toLong()).get()
            .addOnSuccessListener { snap ->
                var need = left
                for (d in snap.documents) {
                    if (need <= 0) break
                    @Suppress("UNCHECKED_CAST")
                    val list = d.get("items") as? List<Map<String, Any>>
                    if (list == null) {
                        d.reference.update(mapOf("important" to true, "deleteGroup" to groupId)); need--
                    } else {
                        val newest = list.sortedByDescending { (it["t"] as? Number)?.toLong() ?: 0L }
                            .take(need).mapNotNull { it["k"] as? String }.toSet()
                        val edited = list.map { if (it["k"] in newest) it + mapOf("important" to true, "deleteGroup" to groupId) else it }
                        d.reference.update(mapOf("items" to edited, "important" to true))
                        need -= newest.size
                    }
                }
            }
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
        val dayFmt = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        val failed = ArrayList<JSONObject>()
        for ((hs, group) in batch.groupBy { it.optLong("hs") }) {
            val first = group.minOf { it.optLong("t") }
            val last = group.maxOf { it.optLong("t") }
            val list = group.sortedBy { it.optLong("t") }.map { toMap(it) }
            val doc = hashMapOf<String, Any>(
                "time" to first,
                "timeEnd" to last,
                "hourStart" to hs,
                "day" to dayFmt.format(Date(first)),
                "n" to group.size,
                "batch" to true,
                "items" to list
            )
            if (group.any { it.optBoolean("important") }) doc["important"] = true
            try {
                FirebaseFirestore.getInstance().collection("devices").document(Config.deviceId(ctx))
                    .collection("screens").document("b" + first.toString() + "_" + UUID.randomUUID().toString().substring(0, 6))
                    .set(doc)
            } catch (e: Exception) { failed.addAll(group) }
        }
        if (failed.isNotEmpty()) synchronized(items) {
            items.addAll(0, failed)
            try { file()?.writeText(items.joinToString("") { it.toString() + "\n" }) } catch (x: Exception) {}
        }
    }

    private fun toMap(o: JSONObject): Map<String, Any> {
        val m = HashMap<String, Any>()
        val keys = o.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            if (k == "hs") continue
            when (val v = o.get(k)) {
                is Int -> m[k] = v.toLong()
                is Long, is String, is Boolean, is Double -> m[k] = v
                else -> m[k] = v.toString()
            }
        }
        return m
    }
}

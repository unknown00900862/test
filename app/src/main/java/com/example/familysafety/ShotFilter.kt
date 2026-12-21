package com.example.familysafety

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * On-device screenshot filter (v1.47). Decides, BEFORE anything is uploaded, whether an automatic
 * screenshot is worth keeping. Each skipped shot saves 1 Cloudinary upload + 1 Firestore write.
 *
 * Skips:
 *  - "duplicate": practically the same screen as the last uploaded shot (a call screen where only
 *    the timer moves, a paused video, a chat nobody is typing in). Compared with a 16x16 difference
 *    hash of the screen below the status bar, so the clock / battery icons don't count as a change.
 *  - "blank": an all-black / all-one-colour screen (screen turning off, loading screens).
 *  - "home": a screen that says nothing about what the child is doing — the home-screen launcher,
 *    or the system UI (lock screen, recents, notification shade). An idle phone sitting on the
 *    home or lock screen never burns writes.
 *  - "rate": more than [DEFAULT_INTERVAL_CAP] automatic shots in the last [INTERVAL_WINDOW_MS].
 *    A rolling cap that spreads the day's writes out, so one burst (a video, a busy chat) can't
 *    drain the whole free quota up front and leave the rest of the day with nothing captured.
 *  - "cap": more than [DEFAULT_DAILY_CAP] automatic shots today; after that only one shot per
 *    [CAPPED_GAP_MS] so the day's free write quota is never exhausted by screenshots alone.
 *
 * Manual "Capture now" and deletion-evidence shots never pass through here.
 */
object ShotFilter {
    private const val PREFS = "shot_filter"
    private const val DEFAULT_DAILY_CAP = 600
    /** Set live from devices/{id}.dailyShotCap; 0 = use the default. */
    @Volatile var dailyCap = 0
    private const val CAPPED_GAP_MS = 120_000L

    // Rolling per-interval cap: at most [DEFAULT_INTERVAL_CAP] automatic uploads in any
    // [INTERVAL_WINDOW_MS] stretch. Distinct from the daily cap — this one evens the writes
    // out across the day instead of just stopping once a day's total is hit. 40 per 10 min is
    // ~4/min at peak (well above the 1/sec OS screenshot floor), but caps a sustained burst.
    private const val DEFAULT_INTERVAL_CAP = 40
    private const val INTERVAL_WINDOW_MS = 10 * 60_000L
    /** Set live from devices/{id}.intervalShotCap; 0 = use the default. */
    @Volatile var intervalCap = 0

    private const val DUP_BITS = 10          // of 256 hash bits
    private const val DUP_REFRESH_MS = 15 * 60_000L   // re-upload an unchanged screen every 15 min

    // Packages whose screens say nothing about activity: the home launcher and the system UI
    // (lock screen, recents, quick-settings / notification shade). Skipped as "home".
    private val HOME_PKGS = setOf(
        "com.android.systemui",
        "com.google.android.apps.nexuslauncher",
        "com.sec.android.app.launcher"
    )

    @Volatile private var lastHash: LongArray? = null
    @Volatile private var lastUploadAt = 0L
    // Upload timestamps inside the last INTERVAL_WINDOW_MS, for the rolling cap. In memory only;
    // a process restart just starts a fresh window, which is harmless.
    private val recentUploads = ArrayDeque<Long>()

    private fun today() = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    /** Returns the skip reason, or null to upload. */
    fun check(context: Context, bmp: Bitmap, pkg: String?): String? {
        val p = pkg ?: ""
        if (isHome(p)) return "home"

        val small = try { sample(bmp) } catch (e: Exception) { return null }
        if (isBlank(small)) return "blank"

        val hash = dHash(small)
        val prev = lastHash
        val now = System.currentTimeMillis()
        if (prev != null && distance(prev, hash) <= DUP_BITS && now - lastUploadAt < DUP_REFRESH_MS) return "duplicate"

        // Rolling per-interval cap: count uploads still inside the window and refuse once full.
        val iCap = if (intervalCap > 0) intervalCap else DEFAULT_INTERVAL_CAP
        synchronized(recentUploads) {
            while (recentUploads.isNotEmpty() && now - recentUploads.first() > INTERVAL_WINDOW_MS) recentUploads.removeFirst()
            if (recentUploads.size >= iCap) return "rate"
        }

        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val day = today()
        val n = if (prefs.getString("day", "") == day) prefs.getInt("uploaded", 0) else 0
        val cap = if (dailyCap > 0) dailyCap else DEFAULT_DAILY_CAP
        if (n >= cap && now - lastUploadAt < CAPPED_GAP_MS) return "cap"

        lastHash = hash
        return null
    }

    /** Home launcher or system UI (lock screen / recents / shade) — nothing worth capturing. */
    private fun isHome(pkg: String): Boolean =
        pkg.contains("launcher", ignoreCase = true) || pkg in HOME_PKGS

    fun noteUploaded(context: Context) {
        val now = System.currentTimeMillis()
        lastUploadAt = now
        synchronized(recentUploads) { recentUploads.addLast(now) }
        bump(context, "uploaded")
    }

    fun noteSkipped(context: Context, reason: String) = bump(context, "skip_$reason")

    private fun bump(context: Context, key: String) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val day = today()
        synchronized(this) {
            val e = prefs.edit()
            if (prefs.getString("day", "") != day) {
                e.clear(); e.putString("day", day)
                e.putInt(key, 1)
            } else e.putInt(key, prefs.getInt(key, 0) + 1)
            e.apply()
        }
    }

    /** Today's numbers for the health report: uploaded and skipped per reason. */
    fun stats(context: Context): Map<String, Any> {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (prefs.getString("day", "") != today()) return mapOf("day" to today(), "uploaded" to 0)
        val m = HashMap<String, Any>()
        m["day"] = today()
        for ((k, v) in prefs.all) if (v is Int) m[k] = v
        return m
    }

    // ---- image math (all on a 17x17 grey sample, so it costs well under a millisecond) ----

    private const val W = 17
    private const val H = 17

    /** Grey levels of a 17x17 sample of the screen, skipping the top 6% (status bar). */
    private fun sample(src: Bitmap): IntArray {
        val top = (src.height * 0.06f).toInt()
        val crop = Bitmap.createBitmap(src, 0, top, src.width, src.height - top)
        val s = Bitmap.createScaledBitmap(crop, W, H, true)
        val out = IntArray(W * H)
        for (y in 0 until H) for (x in 0 until W) {
            val c = s.getPixel(x, y)
            out[y * W + x] = (Color.red(c) * 299 + Color.green(c) * 587 + Color.blue(c) * 114) / 1000
        }
        if (s !== crop) s.recycle()
        if (crop !== src) crop.recycle()
        return out
    }

    private fun isBlank(g: IntArray): Boolean {
        val mean = g.average()
        var v = 0.0
        for (x in g) v += (x - mean) * (x - mean)
        return Math.sqrt(v / g.size) < 4.0
    }

    /** 256-bit horizontal difference hash (16 compares x 16 rows) as 4 longs. */
    private fun dHash(g: IntArray): LongArray {
        val out = LongArray(4)
        var bit = 0
        for (y in 0 until 16) for (x in 0 until 16) {
            if (g[y * W + x] > g[y * W + x + 1]) out[bit / 64] = out[bit / 64] or (1L shl (bit % 64))
            bit++
        }
        return out
    }

    private fun distance(a: LongArray, b: LongArray): Int {
        var d = 0
        for (i in a.indices) d += java.lang.Long.bitCount(a[i] xor b[i])
        return d
    }
}

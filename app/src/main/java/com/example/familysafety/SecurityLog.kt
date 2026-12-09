package com.example.familysafety

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions

/**
 * Records unauthorised-access / tamper security events to devices/{id}/securityEvents, so the
 * parent dashboard can show when the app was interfered with on the phone.
 *
 * HONEST SCOPE (Android 16, this app is a Device *Admin* + Accessibility service, NOT a Device
 * Owner): we can only record what Android exposes to an ordinary app. Some events are detected
 * instantly (a wrong PIN on our own gate, the accessibility service being unbound), others only
 * on the next 2-minute health poll or on the next app start (revoking a permission kills the
 * process, so it can only be noticed after a restart). We never claim to detect something Android
 * hides from us, and `detected:true` just marks that this record was produced by a real signal.
 *
 * Reliability: Firestore's on-device persistence makes every write durable and auto-retried when
 * the phone is back online and signed in, so an event raised while offline is not lost and is not
 * duplicated (transition events are de-duped here; one-off events use a unique id). A failure in
 * here is swallowed — security logging must never crash the app it is protecting.
 */
object SecurityLog {

    private const val PREFS = "fs_sec"
    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Write one security event; returns its doc id. Never throws. */
    fun log(ctx: Context, type: String, desc: String, extra: Map<String, Any?> = emptyMap()): String {
        val id = System.currentTimeMillis().toString(36) + "_" + (100000..999999).random()
        try {
            ensureAuth()
            val dev = Config.deviceId(ctx)
            val data = HashMap<String, Any>()
            data["type"] = type
            data["time"] = System.currentTimeMillis()
            data["desc"] = desc
            data["device"] = dev
            data["detected"] = true
            if (!extra.containsKey("source")) data["source"] = "app"
            for ((k, v) in extra) if (v != null) data[k] = v
            FirebaseFirestore.getInstance()
                .collection("devices").document(dev)
                .collection("securityEvents").document(id)
                .set(data as Map<String, Any>, SetOptions.merge())
        } catch (e: Exception) { /* never crash the caller */ }
        return id
    }

    /** Best-effort sign-in so queued writes can sync (the app is usually already signed in). */
    fun ensureAuth() {
        try {
            val a = FirebaseAuth.getInstance()
            if (a.currentUser == null) a.signInWithEmailAndPassword(Config.LOGIN_EMAIL, Config.LOGIN_PASSWORD)
        } catch (e: Exception) {}
    }

    /** Log an accessibility ON/OFF change exactly once per real transition (de-duped across the
     *  accessibility service's own unbind signal AND the MonitorService health poll). */
    fun noteAccessibility(ctx: Context, on: Boolean) {
        val p = prefs(ctx); val cur = if (on) "on" else "off"; val last = p.getString("acc", null)
        if (last == cur) return
        p.edit().putString("acc", cur).apply()
        if (last != null) log(ctx, if (on) "accessibility_enabled" else "accessibility_disabled",
            if (on) "Accessibility service was turned back on — monitoring resumed"
            else "Accessibility service was turned OFF — screen capture stops until it is re-enabled",
            mapOf("source" to "accessibility", "accessibilityOn" to on))
    }

    /** Log a permission grant/revoke exactly once per real transition. */
    fun notePermission(ctx: Context, key: String, granted: Boolean, label: String) {
        val p = prefs(ctx); val cur = if (granted) "y" else "n"; val last = p.getString("perm_$key", null)
        if (last == cur) return
        p.edit().putString("perm_$key", cur).apply()
        if (last != null) log(ctx, if (granted) "permission_granted" else "permission_revoked",
            if (granted) "$label permission was granted" else "$label permission was REVOKED",
            mapOf("source" to "poll", "permission" to key, "granted" to granted))
    }

    /** Heartbeat written on each health report; used by [checkRestart] to spot a real restart. */
    fun heartbeat(ctx: Context) { try { prefs(ctx).edit().putLong("alive", System.currentTimeMillis()).apply() } catch (e: Exception) {} }

    /** Called from MonitorService.onCreate: if the service had been dead a while, record that the
     *  app was stopped and has now recovered (a normal 2-min gap is ignored). */
    fun checkRestart(ctx: Context) {
        try {
            val p = prefs(ctx); val last = p.getLong("alive", 0L); val now = System.currentTimeMillis()
            if (last > 0 && now - last > 15 * 60_000L)
                log(ctx, "monitor_restarted", "Monitoring restarted after being stopped for about ${(now - last) / 60000} min",
                    mapOf("source" to "service"))
            p.edit().putLong("alive", now).apply()
        } catch (e: Exception) {}
    }
}

package com.example.familysafety

import android.content.Context
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Stores the self-protection PIN as a salted SHA-256 hash in SharedPreferences.
 *
 * The raw PIN is never written to disk. A per-install random salt is generated the
 * first time a PIN is set. This is a deterrent for a child's phone, not a vault:
 * "Clear data" on the app would erase the hash, which is exactly why the accessibility
 * service also gates the App-info screen (where Clear data lives).
 */
object PinStore {

    private const val PREFS = "fs_prefs"
    private const val KEY_HASH = "pin_hash"
    private const val KEY_SALT = "pin_salt"
    private const val KEY_FAILS = "pin_fails"       // consecutive wrong attempts
    private const val KEY_LOCK = "pin_lock_until"   // epoch ms until which entry is locked

    private fun prefs(ctx: Context) =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** True once a PIN has been set — self-protection guards only activate after this. */
    fun isSet(ctx: Context): Boolean {
        val p = prefs(ctx)
        return !p.getString(KEY_HASH, null).isNullOrEmpty() &&
            !p.getString(KEY_SALT, null).isNullOrEmpty()
    }

    /** Set (or replace) the PIN. Generates a fresh salt each time. */
    fun setPin(ctx: Context, pin: String) {
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val saltHex = salt.toHex()
        prefs(ctx).edit()
            .putString(KEY_SALT, saltHex)
            .putString(KEY_HASH, hash(pin, saltHex))
            .apply()
    }

    /** True when [pin] matches the stored hash. False if no PIN is set. */
    fun verify(ctx: Context, pin: String): Boolean {
        val p = prefs(ctx)
        val salt = p.getString(KEY_SALT, null) ?: return false
        val stored = p.getString(KEY_HASH, null) ?: return false
        return constantTimeEquals(stored, hash(pin, salt))
    }

    // ---- failed-attempt tracking + progressive lockout -------------------------------------
    // The PIN itself is already a strong-enough deterrent hash, but a 4-digit PIN is brute-forceable
    // by hand, so slow a persistent guesser down and record each try as a security event upstream.

    fun failCount(ctx: Context): Int = prefs(ctx).getInt(KEY_FAILS, 0)
    fun lockedUntil(ctx: Context): Long = prefs(ctx).getLong(KEY_LOCK, 0L)
    fun isLocked(ctx: Context): Boolean = System.currentTimeMillis() < lockedUntil(ctx)

    /** Record a wrong attempt; returns the new consecutive-fail count and applies a growing lockout. */
    fun recordFail(ctx: Context): Int {
        val n = failCount(ctx) + 1
        val lockMs = when { n >= 10 -> 15 * 60_000L; n >= 8 -> 5 * 60_000L; n >= 5 -> 30_000L; else -> 0L }
        val e = prefs(ctx).edit().putInt(KEY_FAILS, n)
        if (lockMs > 0) e.putLong(KEY_LOCK, System.currentTimeMillis() + lockMs)
        e.apply()
        return n
    }

    /** A correct PIN clears the fail counter and any lockout. */
    fun recordSuccess(ctx: Context) { prefs(ctx).edit().putInt(KEY_FAILS, 0).putLong(KEY_LOCK, 0L).apply() }

    private fun hash(pin: String, saltHex: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        md.update(saltHex.toByteArray(Charsets.UTF_8))
        return md.digest(pin.toByteArray(Charsets.UTF_8)).toHex()
    }

    private fun ByteArray.toHex(): String =
        joinToString("") { "%02x".format(it) }

    /** Length-constant compare so timing doesn't leak how much of the hash matched. */
    private fun constantTimeEquals(a: String, b: String): Boolean {
        if (a.length != b.length) return false
        var diff = 0
        for (i in a.indices) diff = diff or (a[i].code xor b[i].code)
        return diff == 0
    }
}

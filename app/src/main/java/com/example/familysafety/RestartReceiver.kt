package com.example.familysafety

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * Fired by the AlarmManager watchdog (set with setAndAllowWhileIdle, so it goes off even during Doze
 * and Battery Saver). If the OS killed the monitor service in the background — which it does more
 * aggressively at low battery — this brings it straight back. The service re-arms the next alarm when
 * it starts, so the watchdog keeps ticking. Note: a user "Force stop" still halts everything until the
 * app is opened again; Android gives no way around that.
 */
class RestartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        try {
            ContextCompat.startForegroundService(context, Intent(context, MonitorService::class.java))
        } catch (e: Exception) { /* can't start from background in a rare state; next alarm retries */ }
    }
}

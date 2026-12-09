package com.example.familysafety

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/** Restarts the monitor service automatically after the phone reboots. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action == Intent.ACTION_BOOT_COMPLETED) {
            ContextCompat.startForegroundService(
                context, Intent(context, MonitorService::class.java)
            )
            SecurityLog.log(context, "device_reboot", "Device was rebooted; monitoring restarted automatically", mapOf("source" to "boot"))
        }
    }
}

package com.example.familysafety

import android.app.admin.DeviceAdminReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent

/**
 * Device-admin component for FamilySafety self-protection.
 *
 * While this admin is ACTIVE, Android blocks a direct uninstall of the app and greys
 * out the Play Store "Uninstall" button. To uninstall, the user must first reach the
 * system "Deactivate device admin" screen — which [CaptureAccessibilityService] guards
 * behind the PIN overlay. [onDisableRequested] adds a visible warning on that screen.
 *
 * It holds only force-lock + watch-login policies (see res/xml/device_admin.xml): no
 * wipe, no forced password, no camera lockout.
 */
class AdminReceiver : DeviceAdminReceiver() {

    override fun onDisableRequested(context: Context, intent: Intent): CharSequence {
        return "Turning this off removes Family Safety's tamper protection. " +
            "Your parent will be notified. Enter the PIN to continue."
    }

    companion object {
        /** The admin component, used by MainActivity to enable it and to check status. */
        fun component(context: Context) = ComponentName(context, AdminReceiver::class.java)
    }
}

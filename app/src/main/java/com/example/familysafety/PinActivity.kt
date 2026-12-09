package com.example.familysafety

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity

/**
 * Full-screen PIN gate shown by [CaptureAccessibilityService] when the user lands on a
 * screen that could disable or remove Family Safety (App info, Deactivate-device-admin,
 * the app's Accessibility toggle, or its Play Store page).
 *
 * Correct PIN  → finish; a short grace window lets the parent act on the screen behind.
 * Wrong / Cancel / Back → send the user to the launcher (HOME) so they never reach it.
 */
class PinActivity : AppCompatActivity() {

    companion object {
        // How long after a correct PIN the guarded screens stay unlocked, so finishing
        // this overlay doesn't immediately re-trigger it on the same screen.
        private const val GRACE_MS = 60_000L
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Show over the lock screen / keep awake while the gate is up.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            )
        }
        // Block screenshots of the PIN entry itself.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

        setContentView(R.layout.activity_pin)

        val pinField = findViewById<EditText>(R.id.pinField)
        val title = findViewById<TextView>(R.id.pinTitle)
        title.text = if (PinStore.isLocked(this)) {
            val secs = (PinStore.lockedUntil(this) - System.currentTimeMillis()) / 1000 + 1
            "Locked — try again in ${secs}s"
        } else "Enter PIN to continue"

        val submit = {
            if (PinStore.isLocked(this)) {
                val secs = (PinStore.lockedUntil(this) - System.currentTimeMillis()) / 1000 + 1
                Toast.makeText(this, "Too many wrong attempts. Wait ${secs}s.", Toast.LENGTH_SHORT).show()
            } else {
                val entered = pinField.text.toString().trim()
                if (PinStore.verify(this, entered)) {
                    PinStore.recordSuccess(this)
                    SecurityLog.log(this, "pin_success", "Correct PIN entered at a protected screen", mapOf("source" to "pin"))
                    CaptureAccessibilityService.unlockUntil = System.currentTimeMillis() + GRACE_MS
                    CaptureAccessibilityService.pinShowing = false
                    finish()
                } else {
                    val n = PinStore.recordFail(this)
                    SecurityLog.log(this, "pin_failed", "Incorrect PIN entered at a protected screen (attempt $n)", mapOf("source" to "pin", "failCount" to n))
                    if (PinStore.isLocked(this)) SecurityLog.log(this, "pin_lockout", "PIN entry locked after $n failed attempts", mapOf("source" to "pin", "failCount" to n))
                    pinField.text = null
                    Toast.makeText(this, "Wrong PIN", Toast.LENGTH_SHORT).show()
                    goHome()
                }
            }
        }

        findViewById<Button>(R.id.pinOk).setOnClickListener { submit() }
        findViewById<Button>(R.id.pinCancel).setOnClickListener { goHome() }
        pinField.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) { submit(); true } else false
        }

        // Back button must not reveal the guarded screen behind us.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goHome()
        })
    }

    /** Leave to the home launcher, closing this gate and the screen behind it. */
    private fun goHome() {
        CaptureAccessibilityService.pinShowing = false
        startActivity(
            Intent(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_HOME)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        finish()
    }

    override fun onDestroy() {
        super.onDestroy()
        CaptureAccessibilityService.pinShowing = false
    }
}

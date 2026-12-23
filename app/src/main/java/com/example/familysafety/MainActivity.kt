package com.example.familysafety

import android.Manifest
import android.app.AppOpsManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions

/**
 * One-time setup screen (used by the parent). Grants the permissions, then
 * starts the always-on monitor service.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var status: TextView
    private val auth by lazy { FirebaseAuth.getInstance() }
    private val db by lazy { FirebaseFirestore.getInstance() }

    // "Allow everything" guided flow state.
    private var flowActive = false
    private var flowStep = 0
    private var awaitingReturn = false

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        updateStatus()
        if (flowActive && flowStep == 1) runAllowAllStep(2)
    }

    private val bgLocLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        updateStatus()
        if (flowActive && flowStep == 2) runAllowAllStep(3)
    }


    private val mpManager by lazy {
        getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    }

    private val dpm by lazy { getSystemService(DevicePolicyManager::class.java) }
    private fun adminComponent() = AdminReceiver.component(this)
    private fun isAdminActive() = dpm.isAdminActive(adminComponent())

    private val adminLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        updateStatus()
        Toast.makeText(
            this,
            if (isAdminActive()) "App protection is ON — the app can't be uninstalled without the PIN."
            else "Protection not enabled.",
            Toast.LENGTH_LONG
        ).show()
    }

    private val screenLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == RESULT_OK && result.data != null) {
            ScreenService.resultCode = result.resultCode
            ScreenService.resultData = result.data
            ContextCompat.startForegroundService(this, Intent(this, ScreenService::class.java))
            Toast.makeText(this, "Screen capture started.", Toast.LENGTH_SHORT).show()
        } else {
            Toast.makeText(this, "Screen capture not allowed.", Toast.LENGTH_SHORT).show()
        }
        if (flowActive && flowStep == 6) runAllowAllStep(7)
    }

    // Parent picks a folder (any app's media, recordings, downloads…) to back up recursively.
    private val folderPickerLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { uri ->
        if (uri != null) {
            val name = folderDisplayName(uri)
            MediaFolders.add(this, uri, name)
            syncMediaFoldersToDevice()
            Toast.makeText(this, "Backing up folder: $name (incl. subfolders)", Toast.LENGTH_LONG).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        status = findViewById(R.id.status)

        signIn()

        findViewById<Button>(R.id.btnAllowAll).setOnClickListener { startAllowAll() }
        findViewById<Button>(R.id.btnLocation).setOnClickListener { requestForegroundPerms() }
        findViewById<Button>(R.id.btnBgLocation).setOnClickListener { requestBackgroundLocation() }
        findViewById<Button>(R.id.btnUsage).setOnClickListener { openUsageAccess() }
        findViewById<Button>(R.id.btnBattery).setOnClickListener { requestIgnoreBattery() }
        findViewById<Button>(R.id.btnScreen).setOnClickListener { requestScreenCapture() }
        findViewById<Button>(R.id.btnAccessibility).setOnClickListener { openAccessibilitySettings() }
        findViewById<Button>(R.id.btnNotifAccess).setOnClickListener { openNotifAccess() }
        findViewById<Button>(R.id.btnFiles).setOnClickListener { openFilesAccess() }
        findViewById<Button>(R.id.btnMediaFolder).setOnClickListener { openMediaFolders() }
        findViewById<Button>(R.id.btnStart).setOnClickListener { startMonitoring() }
        findViewById<Button>(R.id.btnKeepRunning).setOnClickListener { showKeepRunningGuide() }
        findViewById<Button>(R.id.btnProtect).setOnClickListener { onProtectClicked() }
    }

    // ---------------------------------------------------------------------------------
    // Self-protection: PIN + Device Admin (blocks uninstall / force-stop / disable
    // without the PIN). The accessibility service gates the Settings & Play Store
    // screens; this screen sets the PIN and turns the Device Admin on/off.
    // ---------------------------------------------------------------------------------

    private fun onProtectClicked() {
        if (!isAdminActive()) {
            if (PinStore.isSet(this)) enableAdmin()
            else showSetPinDialog { enableAdmin() }
            return
        }
        // Already protected — offer to change the PIN or turn protection off.
        AlertDialog.Builder(this)
            .setTitle("App protection is ON")
            .setItems(arrayOf("Change PIN", "Turn off protection")) { _, which ->
                when (which) {
                    0 -> verifyPin("Enter current PIN") { showSetPinDialog(null) }
                    1 -> verifyPin("Enter PIN to turn off protection") { disableAdmin() }
                }
            }
            .setNegativeButton("Close", null)
            .show()
    }

    private fun enableAdmin() {
        if (isAdminActive()) { updateStatus(); return }
        val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
            .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, adminComponent())
            .putExtra(
                DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                "Family Safety uses this so the app can't be uninstalled or disabled " +
                    "without the PIN you just set."
            )
        try {
            adminLauncher.launch(intent)
        } catch (e: Exception) {
            Toast.makeText(this, "Couldn't open the Device Admin screen.", Toast.LENGTH_LONG).show()
        }
    }

    private fun disableAdmin() {
        try { dpm.removeActiveAdmin(adminComponent()) } catch (e: Exception) { }
        updateStatus()
        Toast.makeText(this, "Protection turned off. The app can now be uninstalled.", Toast.LENGTH_LONG).show()
    }

    /** Set (or change) the PIN: enter + confirm, min 4 digits. Runs [onDone] on success. */
    private fun showSetPinDialog(onDone: (() -> Unit)?) {
        val pin1 = EditText(this).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
            hint = "New PIN (min 4 digits)"
        }
        val pin2 = EditText(this).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
            hint = "Confirm PIN"
        }
        val container = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(48, 24, 48, 0)
            addView(pin1); addView(pin2)
        }
        AlertDialog.Builder(this)
            .setTitle("Set protection PIN")
            .setMessage("You'll enter this PIN to uninstall, force-stop, clear data, or turn off screen monitoring.")
            .setView(container)
            .setPositiveButton("Save") { _, _ ->
                val a = pin1.text.toString().trim()
                val b = pin2.text.toString().trim()
                when {
                    a.length < 4 -> { toast("PIN must be at least 4 digits."); showSetPinDialog(onDone) }
                    a != b -> { toast("PINs don't match."); showSetPinDialog(onDone) }
                    else -> {
                        PinStore.setPin(this, a)
                        toast("PIN saved.")
                        updateStatus()
                        onDone?.invoke()
                    }
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    /** Prompt for the existing PIN; runs [onOk] only if it verifies. */
    private fun verifyPin(title: String, onOk: () -> Unit) {
        val field = EditText(this).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
            hint = "PIN"
        }
        AlertDialog.Builder(this)
            .setTitle(title)
            .setView(field)
            .setPositiveButton("OK") { _, _ ->
                if (PinStore.verify(this, field.text.toString().trim())) onOk()
                else toast("Wrong PIN.")
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    override fun onResume() {
        super.onResume()
        updateStatus()
        // Self-heal / simplify setup: opening the app always (re)starts monitoring, so the
        // parent never has to remember "7. START monitoring", and a MonitorService the OS
        // killed (battery / low memory) revives the next time the app is opened. Safe and
        // idempotent — MonitorService foregrounds defensively (tolerates a missing location
        // permission) and signs itself in, and it is START_STICKY, so a repeat start just
        // re-runs onStartCommand. Skipped only while the guided setup flow is running, since
        // that flow starts monitoring itself at its final step.
        if (!flowActive) {
            ContextCompat.startForegroundService(this, Intent(this, MonitorService::class.java))
        }
        // Settings-based steps (battery, usage access) return here; advance the flow.
        if (flowActive && awaitingReturn) {
            awaitingReturn = false
            runAllowAllStep(flowStep + 1)
        }
    }

    /** Start the one-tap guided setup. */
    private fun startAllowAll() {
        flowActive = true
        awaitingReturn = false
        Toast.makeText(this, "Approve each prompt that appears…", Toast.LENGTH_SHORT).show()
        runAllowAllStep(1)
    }

    /**
     * Runs one step of the guided setup, then each step's result (permission callback or
     * returning from a Settings screen) calls the next step until screen capture + monitoring
     * are on. The parent only taps "Allow" on each system prompt.
     */
    private fun runAllowAllStep(step: Int) {
        flowStep = step
        when (step) {
            1 -> requestForegroundPerms()
            2 -> if (Build.VERSION.SDK_INT >= 29) {
                bgLocLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            } else runAllowAllStep(3)
            3 -> { awaitingReturn = true; requestIgnoreBattery() }
            4 -> { awaitingReturn = true; openUsageAccess() }
            5 -> openNotifAccess()
            // Android 11+: use the accessibility capture (one-time, no "Start recording?"
            // prompt on every launch). MediaProjection is only the fallback for older phones;
            // running both would upload every screenshot twice.
            6 -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                if (isAccessibilityCaptureOn()) runAllowAllStep(7) else openAccessibilitySettings()
            } else requestScreenCapture()
            else -> {
                flowActive = false
                startMonitoring()
                Toast.makeText(this, "All set — monitoring is on.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun signIn() {
        if (auth.currentUser != null) return
        auth.signInWithEmailAndPassword(Config.LOGIN_EMAIL, Config.LOGIN_PASSWORD)
            .addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    Toast.makeText(this, "Sign-in failed: ${task.exception?.message}", Toast.LENGTH_LONG).show()
                }
                updateStatus()
            }
    }

    private fun requestForegroundPerms() {
        val perms = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= 33) perms.add(Manifest.permission.POST_NOTIFICATIONS)
        permLauncher.launch(perms.toTypedArray())
    }

    private fun requestBackgroundLocation() {
        if (Build.VERSION.SDK_INT >= 29) {
            bgLocLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        } else {
            Toast.makeText(this, "Not needed on this Android version.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun openUsageAccess() {
        startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
    }

    /**
     * Opens Accessibility settings so the parent can enable the screen-monitoring
     * service once. After that it auto-resumes on its own (no re-consent, no reboot tap).
     * A permanent notification stays visible the whole time it is active.
     */
    private fun openAccessibilitySettings() {
        if (isAccessibilityCaptureOn()) {
            Toast.makeText(this, "Screen monitoring is already on.", Toast.LENGTH_SHORT).show()
            if (flowActive && flowStep == 6) runAllowAllStep(7)
            return
        }
        val msg = """
            1. Tap OPEN ACCESSIBILITY.
            2. Under "Downloaded apps", tap Family Safety.
               (It is not inside Visual / Hearing / Dexterity assistance.)
            3. Turn "Use Family Safety" on, then tap Allow.

            Switch greyed out or "Restricted setting"?
            This happens on Android 13+ for apps installed from an APK file.
            Tap UNLOCK, then ⋮ (top-right) → Allow restricted settings,
            come back and do steps 1–3 again.
        """.trimIndent()
        AlertDialog.Builder(this)
            .setTitle("Turn on screen monitoring")
            .setMessage(msg)
            .setPositiveButton("Open Accessibility") { _, _ ->
                if (flowActive) awaitingReturn = true
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
            .setNeutralButton("Unlock") { _, _ ->
                if (flowActive) awaitingReturn = true
                openAppDetails()
            }
            .setNegativeButton("Later") { _, _ ->
                if (flowActive && flowStep == 6) runAllowAllStep(7)
            }
            .setCancelable(false)
            .show()
    }

    /** True when CaptureAccessibilityService is switched on in Settings > Accessibility. */
    private fun isAccessibilityCaptureOn(): Boolean {
        val enabled = Settings.Secure.getString(
            contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        val me = ComponentName(this, CaptureAccessibilityService::class.java)
        return enabled.split(':').any {
            ComponentName.unflattenFromString(it) == me
        }
    }

    /**
     * Opens "Notification access" so the parent can let the app read call notifications
     * from WhatsApp / Instagram / Snapchat etc. Granted once, it persists across reboots.
     * This logs that an app call happened (who / when / voice-or-video) — it cannot record
     * audio; Android gives no app access to VoIP call audio.
     */
    private fun openNotifAccess() {
        if (isNotifAccessOn()) {
            Toast.makeText(this, "App-call logging is already on.", Toast.LENGTH_SHORT).show()
            if (flowActive && flowStep == 5) runAllowAllStep(6)
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Turn on app-call logging")
            .setMessage(
                "1. Tap OPEN SETTINGS.\n" +
                "2. Find \"Family Safety app calls\" in the list.\n" +
                "3. Turn it on and tap Allow.\n\n" +
                "This records who called and when on WhatsApp, Instagram, Snapchat and " +
                "similar apps — not the audio (no app can record VoIP call audio)."
            )
            .setPositiveButton("Open settings") { _, _ ->
                if (flowActive) awaitingReturn = true
                try {
                    startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                } catch (e: Exception) {
                    startActivity(Intent(Settings.ACTION_SETTINGS))
                }
            }
            .setNegativeButton("Later") { _, _ ->
                if (flowActive && flowStep == 5) runAllowAllStep(6)
            }
            .setCancelable(false)
            .show()
    }

    /** True when our NotificationListenerService is switched on in Settings. */
    private fun isNotifAccessOn(): Boolean {
        val flat = Settings.Secure.getString(
            contentResolver, "enabled_notification_listeners"
        ) ?: return false
        val me = ComponentName(this, CallNotificationListenerService::class.java)
        return flat.split(':').any {
            ComponentName.unflattenFromString(it) == me
        }
    }

    /** True when we can read other apps' shared media (All files access on 11+, legacy read below). */
    private fun isFilesAccessOn(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
            android.os.Environment.isExternalStorageManager()
        else androidx.core.content.ContextCompat.checkSelfPermission(
            this, Manifest.permission.READ_EXTERNAL_STORAGE
        ) == PackageManager.PERMISSION_GRANTED
    }

    /**
     * Opens "All files access" so the app can read WhatsApp/Telegram voice & video messages that
     * those apps save to shared storage. On Android 10 and below, just requests the legacy read
     * permission. Nothing is captured until this is granted.
     */
    private fun openFilesAccess() {
        if (isFilesAccessOn()) {
            Toast.makeText(this, "Voice/video capture access is already on.", Toast.LENGTH_SHORT).show()
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            AlertDialog.Builder(this)
                .setTitle("Allow voice/video capture")
                .setMessage(
                    "To save WhatsApp & Telegram voice messages and videos, turn ON " +
                    "\"Allow access to manage all files\" for Family Safety on the next screen.\n\n" +
                    "Snapchat and Instagram keep their media private, so those can't be captured."
                )
                .setPositiveButton("Open settings") { _, _ ->
                    try {
                        startActivity(
                            Intent(
                                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                                Uri.parse("package:$packageName")
                            )
                        )
                    } catch (e: Exception) {
                        try { startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)) } catch (e2: Exception) {}
                    }
                }
                .setNegativeButton("Later", null)
                .show()
        } else {
            permLauncher.launch(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE))
        }
    }

    private fun folderDisplayName(uri: Uri): String {
        val docId = try { DocumentsContract.getTreeDocumentId(uri) } catch (e: Exception) { uri.lastPathSegment ?: "Folder" }
        val tail = docId.substringAfterLast(':').substringAfterLast('/')
        return if (tail.isNotBlank()) tail else (uri.lastPathSegment ?: "Folder")
    }

    private fun syncMediaFoldersToDevice() {
        val arr = MediaFolders.list(this).map {
            mapOf("id" to it.id, "name" to it.name, "type" to it.type,
                  "path" to (if (it.type == "path") it.uri else ""))
        }
        try {
            db.collection("devices").document(Config.deviceId(this))
                .set(mapOf("mediaFolders" to arr, "mediaFoldersUpdated" to System.currentTimeMillis()), SetOptions.merge())
        } catch (e: Exception) { /* best effort */ }
    }

    /** Manage the folders being backed up: list them (tap to remove) or add a new one. */
    private fun openMediaFolders() {
        val folders = MediaFolders.list(this)
        val b = AlertDialog.Builder(this).setTitle("Media folders to back up")
        if (folders.isEmpty()) {
            b.setMessage("No folders selected yet.\n\nAdd a folder (e.g. a call-recorder or Downloads folder) — the app uploads its audio/video files, including every subfolder, to your dashboard.")
        } else {
            b.setItems(folders.map { "📁 " + it.name }.toTypedArray()) { _, which ->
                val f = folders[which]
                AlertDialog.Builder(this).setTitle(f.name)
                    .setMessage("Stop backing up this folder?\n\nFiles already uploaded stay in your dashboard.")
                    .setPositiveButton("Remove") { _, _ ->
                        MediaFolders.remove(this, f.id); syncMediaFoldersToDevice()
                        Toast.makeText(this, "Removed", Toast.LENGTH_SHORT).show()
                    }
                    .setNegativeButton("Cancel", null).show()
            }
        }
        b.setPositiveButton("Add folder") { _, _ ->
            try { folderPickerLauncher.launch(null) }
            catch (e: Exception) { Toast.makeText(this, "No folder picker available on this device.", Toast.LENGTH_SHORT).show() }
        }
        b.setNeutralButton("Enter path") { _, _ -> enterFolderPath() }
        b.setNegativeButton("Close", null)
        b.show()
    }

    /**
     * Add a folder by typing its full path — needed for hidden "." folders (e.g.
     * /storage/emulated/0/.FamilySafetyMedia/) that Android's folder picker won't show.
     * Reads the folder via the All-files-access permission (step 7).
     */
    private fun enterFolderPath() {
        val input = EditText(this)
        input.setText("/storage/emulated/0/")
        input.setSelection(input.text.length)
        input.hint = "/storage/emulated/0/.FamilySafetyMedia/"
        AlertDialog.Builder(this)
            .setTitle("Enter folder path")
            .setMessage("Type the full path of a folder to back up — including hidden “.” folders the picker can't show. Subfolders are included. Needs All files access (step 7).")
            .setView(input)
            .setPositiveButton("Add") { _, _ ->
                val path = input.text.toString()
                if (!MediaHarvester.hasAccess()) {
                    Toast.makeText(this, "Turn on All files access first (step 7), then add the path.", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }
                val f = MediaFolders.addPath(this, path)
                if (f == null) Toast.makeText(this, "Folder not found or not a directory:\n$path", Toast.LENGTH_LONG).show()
                else { syncMediaFoldersToDevice(); Toast.makeText(this, "Backing up: ${f.name} (incl. subfolders)", Toast.LENGTH_LONG).show() }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun requestIgnoreBattery() {
        if (Build.VERSION.SDK_INT >= 23) {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            intent.data = Uri.parse("package:$packageName")
            try {
                startActivity(intent)
            } catch (e: Exception) {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
        }
    }

    /**
     * Guidance to stop aggressive OEM battery managers from killing the app. Fewer
     * kills means the one-tap "resume screen capture" prompt is needed far less often.
     * Opens the phone's own Battery / Auto-start settings where the user flips the toggles.
     */
    private fun showKeepRunningGuide() {
        val steps = """
            Android (and phone makers like Samsung, Xiaomi, Oppo, Vivo, Realme) often
            stop background apps to save battery. To keep Family Safety running:

            Motorola (moto g): Settings → Battery → Manage background apps →
            Background use → Family Safety → Always allow.
            (Default "Smart use" can stop it in the background.)

            1. Battery → set Family Safety to Unrestricted / Don't optimise.
            2. Open Recent apps, find Family Safety, and lock it (padlock icon).
            3. If an "Auto-start" or "Auto-launch" list is shown, turn it ON for
               Family Safety.

            Tap the buttons below to open those settings.
        """.trimIndent()
        AlertDialog.Builder(this)
            .setTitle("Keep it running")
            .setMessage(steps)
            .setPositiveButton("Battery settings") { _, _ -> openAppDetails() }
            .setNeutralButton("Auto-start settings") { _, _ -> openAutoStartSettings() }
            .setNegativeButton("Close", null)
            .show()
    }

    /** Open this app's system details page (Battery / permissions live here). */
    private fun openAppDetails() {
        try {
            startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(Uri.parse("package:$packageName"))
            )
        } catch (e: Exception) {
            Toast.makeText(this, "Open Settings → Apps → Family Safety → Battery.", Toast.LENGTH_LONG).show()
        }
    }

    /** Try to open the manufacturer's auto-start / background-launch screen if it exists. */
    private fun openAutoStartSettings() {
        val candidates = listOf(
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.letv.android.letvsafe", "com.letv.android.letvsafe.AutobootManageActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
            ComponentName("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity")
        )
        for (cn in candidates) {
            val intent = Intent().setComponent(cn)
            if (packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null) {
                try {
                    startActivity(intent)
                    return
                } catch (e: Exception) { /* try the next one */ }
            }
        }
        // No known manufacturer screen on this phone — the standard app page is enough.
        openAppDetails()
        Toast.makeText(this, "No separate auto-start list on this phone — use Battery → Unrestricted.", Toast.LENGTH_LONG).show()
    }

    private fun requestScreenCapture() {
        // Shows the system consent dialog; on approval the launcher starts ScreenService.
        // On Android 14+ we pin it to the whole display, so the dialog opens straight to
        // "Entire screen" with no "one app" option — the parent only taps Start.
        val intent = if (Build.VERSION.SDK_INT >= 34) {
            mpManager.createScreenCaptureIntent(
                MediaProjectionConfig.createConfigForDefaultDisplay()
            )
        } else {
            mpManager.createScreenCaptureIntent()
        }
        screenLauncher.launch(intent)
    }

    private fun startMonitoring() {
        if (auth.currentUser == null) {
            Toast.makeText(this, "Not signed in yet — check Config.kt password.", Toast.LENGTH_LONG).show()
            return
        }
        ContextCompat.startForegroundService(this, Intent(this, MonitorService::class.java))
        Toast.makeText(this, "Monitoring started.", Toast.LENGTH_SHORT).show()
        updateStatus()
    }

    private fun hasUsageAccess(): Boolean {
        val appOps = getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= 29) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                android.os.Process.myUid(), packageName
            )
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                android.os.Process.myUid(), packageName
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    private fun granted(p: String) =
        ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED

    private fun yesNo(b: Boolean) = if (b) "YES" else "NO"

    private fun updateStatus() {
        val bg = if (Build.VERSION.SDK_INT >= 29)
            granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION) else true
        val sb = StringBuilder()
        sb.append("Signed in:            ").append(yesNo(auth.currentUser != null)).append("\n")
        sb.append("Location:             ").append(yesNo(granted(Manifest.permission.ACCESS_FINE_LOCATION))).append("\n")
        sb.append("Location all-time:    ").append(yesNo(bg)).append("\n")
        sb.append("Usage access:         ").append(yesNo(hasUsageAccess())).append("\n")
        sb.append("Call log:             ").append(yesNo(granted(Manifest.permission.READ_CALL_LOG))).append("\n")
        sb.append("Contacts:             ").append(yesNo(granted(Manifest.permission.READ_CONTACTS))).append("\n")
        sb.append("App-call logging:     ").append(yesNo(isNotifAccessOn())).append("\n")
        sb.append("Voice/video capture:  ").append(yesNo(isFilesAccessOn())).append("\n")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            sb.append("Screen monitoring:    ").append(yesNo(isAccessibilityCaptureOn())).append("\n")
        }
        if (Build.VERSION.SDK_INT >= 33) {
            sb.append("Notifications:        ").append(yesNo(granted(Manifest.permission.POST_NOTIFICATIONS))).append("\n")
        }
        sb.append("PIN set:              ").append(yesNo(PinStore.isSet(this))).append("\n")
        sb.append("App protection:       ").append(yesNo(isAdminActive())).append("\n")
        status.text = sb.toString()
    }
}

package com.example.familysafety

import android.accessibilityservice.AccessibilityService
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.app.NotificationCompat
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Query

/**
 * Captures the screen through the AccessibilityService screenshot API (Android 11+).
 *
 * Unlike MediaProjection this does not need the "Start recording?" consent on every
 * launch, and it restarts itself automatically after a reboot — so there is no
 * repeated tap. It is NOT hidden: while active it shows a permanent, ongoing
 * notification so whoever uses the phone can always see that screen monitoring is on.
 * There is no option to remove that indicator, and it never records audio or calls.
 */
class CaptureAccessibilityService : AccessibilityService() {

    companion object {
        // ---- Self-protection (PIN gate) shared state, set by PinActivity ----
        // While now < unlockUntil, guarded Settings/Store screens are NOT re-gated, so
        // finishing the overlay after a correct PIN doesn't immediately re-trigger it.
        @Volatile @JvmStatic var unlockUntil = 0L
        // True while the PIN overlay is up, so we never stack duplicate gates.
        @Volatile @JvmStatic var pinShowing = false

        // Packages whose sensitive screens we guard.
        private const val PKG_SETTINGS = "com.android.settings"
        private const val PKG_PLAY_STORE = "com.android.vending"
        // Words whose presence (together with our app name) marks a screen as one that
        // could disable or remove the app: App info, Deactivate-admin, our Accessibility
        // toggle, Clear data (which would wipe the PIN), Play Store uninstall.
        private val GUARD_WORDS = listOf(
            "uninstall", "force stop", "force-stop", "disable", "deactivate",
            "clear data", "clear storage", "use family safety", "turn off"
        )

        private const val TAG = "CaptureA11y"
        private const val CHANNEL = "a11y_capture_channel"
        private const val NOTIF_ID = 7
        private const val DEFAULT_INTERVAL_MS = 30_000L
        // takeScreenshot() is rate-limited by the OS to about one per second.
        private const val MIN_GAP_MS = 1_000L
        private const val TYPE_SHOT_GAP_MS = 1_500L   // one shot per ~1.5 s while typing
        // Faster default screenshot cadence while a chat / video / call is in the foreground.
        // The parent can override it from the dashboard (chatCaptureIntervalMs). The OS
        // screenshot cap (MIN_GAP_MS) is the hard floor — 1s is as fast as a shot can go.
        private const val DEFAULT_CHAT_INTERVAL_MS = 2_000L
        // Foreground categories that use the faster "chat" interval instead of the normal one.
        // v1.40: calls, videos and reels no longer use the 2-second cadence. A call screen barely
        // changes, and a video shot every 2 s used thousands of Firestore writes an hour, which
        // exhausted the free daily quota and stopped ALL uploads for the rest of the day.
        private val FAST_CATEGORIES = setOf("chat", "social")

        // A tap whose label contains one of these is treated as a "delete" — it triggers
        // the deletion-evidence burst (5 before + the moment + 2 after, all ★ important).
        private val DELETE_WORDS = listOf("delete", "unsend", "clear chat")
        // How many already-uploaded shots to retro-star as the "before" context.
        private const val DELETE_BEFORE = 5

        // Minimum gap between full content scans of a chat/web screen (text capture is cheap
        // but content-changed fires in bursts, so we throttle the scan itself).
        private const val CONTENT_SCAN_GAP_MS = 600L

        // Known browser URL-bar view ids, so we can read the actual address being visited.
        private val URL_BAR_IDS = listOf(
            "com.android.chrome:id/url_bar",
            "com.chrome.beta:id/url_bar",
            "com.microsoft.emmx:id/url_bar",
            "com.brave.browser:id/url_bar",
            "com.opera.browser:id/url_field",
            "org.mozilla.firefox:id/mozac_browser_toolbar_url_view",
            "com.sec.android.app.sbrowser:id/location_bar_edit_text"
        )

        // Known conversation-title view ids per chat app: the contact/group name shown in the
        // open chat's header. Lets us stamp each captured message/link with WHO the chat was with.
        // Best-effort and app/version specific — a miss just leaves the conversation blank, and the
        // dashboard falls back to time-matching. Most reliable on WhatsApp.
        private val CHAT_TITLE_IDS = mapOf(
            "com.whatsapp" to listOf("com.whatsapp:id/conversation_contact_name"),
            "com.whatsapp.w4b" to listOf("com.whatsapp.w4b:id/conversation_contact_name"),
            "com.instagram.android" to listOf("com.instagram.android:id/thread_title", "com.instagram.android:id/action_bar_title"),
            "org.telegram.messenger" to listOf("org.telegram.messenger:id/action_bar_title"),
            "org.thoughtcrime.securesms" to listOf("org.thoughtcrime.securesms:id/conversation_title", "org.thoughtcrime.securesms:id/title"),
            "com.facebook.orca" to listOf("com.facebook.orca:id/thread_title_name", "com.facebook.orca:id/title"),
            "com.google.android.apps.messaging" to listOf("com.google.android.apps.messaging:id/conversation_title"),
            "com.samsung.android.messaging" to listOf("com.samsung.android.messaging:id/title")
        )
        // Social/messaging + browsers — the only apps we capture typed text / on-screen text from
        // (everything else is system/launcher/keyboard noise). Mirrors the dashboard's list.
        private val TRACKED_PKGS = setOf(
            "com.whatsapp", "com.whatsapp.w4b", "org.telegram.messenger", "org.telegram.plus", "org.thoughtcrime.securesms",
            "com.facebook.orca", "com.facebook.mlite", "com.facebook.katana", "com.facebook.lite", "jp.naver.line.android",
            "com.viber.voip", "com.imo.android.imoim", "com.imo.android.imoimbeta", "com.instagram.android", "com.instagram.lite",
            "com.snapchat.android", "com.discord", "com.bsb.hike", "com.google.android.apps.messaging", "com.samsung.android.messaging",
            "com.android.mms", "com.twitter.android", "com.zhiliaoapp.musically", "com.ss.android.ugc.trill", "com.reddit.frontpage",
            "com.pinterest", "com.linkedin.android", "com.google.android.youtube", "com.tumblr", "com.tinder", "com.skype.raider",
            "com.microsoft.teams", "com.kakao.talk", "com.tencent.mm", "sg.bigo.live", "com.truecaller",
            "com.android.chrome", "com.chrome.beta", "com.chrome.dev", "com.brave.browser", "org.mozilla.firefox", "org.mozilla.focus",
            "com.microsoft.emmx", "com.opera.browser", "com.opera.mini.native", "com.opera.gx", "com.sec.android.app.sbrowser",
            "com.duckduckgo.mobile.android", "com.UCMobile.intl", "com.kiwibrowser.browser", "com.vivaldi.browser", "com.yandex.browser", "mark.via.gp"
        )
    }

    private fun isTracked(pkg: String?): Boolean = pkg != null && TRACKED_PKGS.contains(pkg)

    private val handler = Handler(Looper.getMainLooper())
    private val db by lazy { FirebaseFirestore.getInstance() }

    // Which packages are games — cached so we only ask PackageManager once per app.
    private val gameCache = HashMap<String, Boolean>()

    private var intervalMs = DEFAULT_INTERVAL_MS
    // Faster cadence while a chat/video/call is on screen (devices/{id}.chatCaptureIntervalMs).
    private var chatIntervalMs = DEFAULT_CHAT_INTERVAL_MS
    private var periodicEnabled = true
    // Capture-on-click (devices/{id}.captureOnClick). Defaults ON so a device whose
    // doc has no such field keeps the behaviour that shipped before the toggle existed.
    private var clickCaptureEnabled = true
    // Text/URL capture (devices/{id}.captureText). Defaults ON. Reads links & chat text off
    // the accessibility tree — catches what the ~1/sec screenshot cap would miss.
    private var textCaptureEnabled = true
    private var lastShot = 0L
    private var lastTypeShot = 0L   // throttles screenshots fired while the child is typing
    // Last time we scanned window content for chat text, to throttle the scan.
    private var lastContentScan = 0L
    // Category of the current foreground app, kept fresh so the periodic timer can pick the
    // fast vs. normal interval without re-walking the tree on every tick.
    private var currentCategory = "other"
    // Conversation/contact name currently on screen (chat apps only), stamped onto captured
    // messages/links/taps so the dashboard can show who the chat was with. null when not in a chat.
    private var currentConv: String? = null
    // The game we've already taken a reference shot for this session; cleared when the
    // foreground leaves the game, so re-entering it later shoots a fresh reference.
    private var currentGamePkg: String? = null
    private var settingsReg: ListenerRegistration? = null
    private var commandsReg: ListenerRegistration? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        showIndicator()
        listenForSettings()
        listenForCommands()
        scheduleNext(initial = true)
        SecurityLog.noteAccessibility(applicationContext, true)   // re-enabled (logged only on a real off->on change)
        Log.d(TAG, "accessibility capture connected")
    }

    // We capture on three triggers:
    //
    //  1. TYPE_VIEW_CLICKED / TYPE_VIEW_LONG_CLICKED — ANY tap (send, delete, menu,
    //     button, anything). This fires IRRESPECTIVE of the capture interval, so a
    //     message that is typed, sent and then deleted between two periodic shots is
    //     still caught. The screen is captured as the tap happens, i.e. before a
    //     "delete" actually removes the message. The only limit here is the OS
    //     screenshot rate cap (~1/sec, enforced by MIN_GAP_MS in captureAndUpload),
    //     which no app can exceed.
    //
    //  2. TYPE_WINDOW_STATE_CHANGED — fires right after the screen turns on / is
    //     unlocked and on every app switch, so capture resumes promptly after the
    //     screen was off (the periodic timer alone can be held back by Doze while the
    //     screen is off). Throttled by the configured interval.
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val pkg = event?.packageName?.toString()
        when (event?.eventType) {
            AccessibilityEvent.TYPE_VIEW_CLICKED,
            AccessibilityEvent.TYPE_VIEW_LONG_CLICKED -> {
                // Self-protection: a tap inside Settings/Play Store can open a screen that
                // removes the app — gate it before anything else.
                if (guardIfSensitive(pkg, event.className)) return
                // Capture the tapped item's label + any link in it FIRST. This is a text
                // read, not a screenshot, so it isn't rate-limited: even a link that opens
                // another app and closes in a few hundred ms still has its URL recorded
                // here, before the screen changes. Runs regardless of the screenshot path.
                captureClickText(event, pkg)

                // In a game: take just ONE reference shot per session, never per tap.
                if (isGame(pkg)) { maybeShootGameReference(pkg); return }

                // A "delete" tap always triggers the evidence burst, even if ordinary
                // click-capture is switched off — this is the event we least want to miss.
                if (isDeleteAction(event)) { handleDelete(); return }

                // Every other tap is captured, bypassing the interval, unless the parent
                // switched click-capture off from the dashboard.
                if (!clickCaptureEnabled) return
                captureAndUpload(instant = false)
            }
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                // Self-protection first: catch the moment a guarded screen comes up.
                if (guardIfSensitive(pkg, event.className)) return
                if (isGame(pkg)) { maybeShootGameReference(pkg); return }
                // Left the game — allow a fresh reference shot next time it's opened.
                currentGamePkg = null
                currentCategory = classifyForeground()
                // Reading a browser's address bar on navigation records the real URL even
                // when the page is only on screen for a moment.
                captureBrowserUrl(pkg)
                if (!periodicEnabled || intervalMs <= 0) return
                if (System.currentTimeMillis() - lastShot < effectiveInterval()) return
                captureAndUpload(instant = false)
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                // New content arrived (a message appeared, a page loaded). Harvest chat text
                // and links off the tree. Cheap + throttled; this is what preserves messages
                // that are later deleted and emojis that a screenshot might compress away.
                if (!textCaptureEnabled) return
                if (isGame(pkg)) return
                val now = System.currentTimeMillis()
                if (now - lastContentScan < CONTENT_SCAN_GAP_MS) return
                lastContentScan = now
                harvestVisibleText(pkg)
            }
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> {
                // The child is typing. Typing is not a "tap", so the click path never fires for it —
                // capture a screenshot here (throttled) so what's being written is recorded even if it
                // is sent-and-deleted or never sent. Only in tracked chat/social/browser apps, and only
                // when capture-on-tap is on; still bounded by the OS ~1/sec cap in captureAndUpload.
                if (!clickCaptureEnabled) return
                if (isGame(pkg) || !isTracked(pkg)) return
                val now = System.currentTimeMillis()
                if (now - lastTypeShot < TYPE_SHOT_GAP_MS) return
                lastTypeShot = now
                captureAndUpload(instant = false)
            }
            else -> {}
        }
    }

    /**
     * Self-protection gate. Returns true (and throws up the PIN overlay) when the current
     * foreground screen is one that could disable or uninstall Family Safety:
     *
     *   • App info page .......... guards Uninstall / Force stop / Clear data / Disable
     *   • Deactivate device admin  guards the uninstall path (detected by activity class)
     *   • App's Accessibility page guards the "Use Family Safety" toggle itself
     *   • Play Store app page .... guards uninstall via the store
     *
     * No-ops until a PIN is set, and during the post-unlock grace window.
     */
    private fun guardIfSensitive(pkg: String?, className: CharSequence?): Boolean {
        if (!PinStore.isSet(this)) return false
        if (pinShowing) return true
        if (System.currentTimeMillis() < unlockUntil) return false
        if (pkg == null) return false

        val isSettings = pkg == PKG_SETTINGS
        val isStore = pkg == PKG_PLAY_STORE
        if (!isSettings && !isStore) return false

        // Fast path: the system "Activate/Deactivate device admin" screen.
        val cls = className?.toString().orEmpty()
        val isAdminScreen = cls.contains("DeviceAdminAdd", ignoreCase = true)

        val text = visibleTextLower()
        val mentionsUs = text.contains("family safety") || text.contains(packageName)
        val hasGuardWord = GUARD_WORDS.any { text.contains(it) }

        val shouldGuard = isAdminScreen ||
            (isSettings && mentionsUs && hasGuardWord) ||
            (isStore && mentionsUs && text.contains("uninstall"))

        if (!shouldGuard) return false
        launchPinGate()
        return true
    }

    /** Lowercased dump of the active window's visible text (bounded), for screen matching. */
    private fun visibleTextLower(): String {
        val root = try { rootInActiveWindow } catch (e: Exception) { null } ?: return ""
        val sb = StringBuilder()
        try { collectAllText(root, sb, 0) } catch (e: Exception) { }
        return sb.toString().lowercase()
    }

    private fun collectAllText(node: AccessibilityNodeInfo?, sb: StringBuilder, depth: Int) {
        if (node == null || depth > 40 || sb.length > 4000) return
        node.text?.let { sb.append(it).append(' ') }
        node.contentDescription?.let { sb.append(it).append(' ') }
        for (i in 0 until node.childCount) collectAllText(node.getChild(i), sb, depth + 1)
    }

    private var lastGateLog = 0L
    private fun launchPinGate() {
        pinShowing = true
        // A protected screen (uninstall / force-stop / disable / device-admin / store) was opened.
        // Throttle so repeatedly landing on the same screen doesn't spam identical events.
        val now = System.currentTimeMillis()
        if (now - lastGateLog > 20_000L) {
            lastGateLog = now
            SecurityLog.log(applicationContext, "protected_screen",
                "A screen that can uninstall or disable the app was opened — PIN requested",
                mapOf("source" to "accessibility"))
        }
        try {
            startActivity(
                Intent(this, PinActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS
                )
            )
        } catch (e: Exception) {
            pinShowing = false
            Log.w(TAG, "could not show PIN gate", e)
        }
    }

    /** Screenshot interval for the current foreground: faster for chat/video/call. */
    private fun effectiveInterval(): Long {
        val base = if (currentCategory in FAST_CATEGORIES) chatIntervalMs else intervalMs
        return maxOf(base, MIN_GAP_MS)
    }

    /** Record the label of the tapped item and any link inside it (instant, not throttled). */
    private fun captureClickText(event: AccessibilityEvent, pkg: String?) {
        if (!textCaptureEnabled) return
        val sb = StringBuilder()
        event.text?.forEach { sb.append(it).append(' ') }
        event.contentDescription?.let { sb.append(it).append(' ') }
        try {
            event.source?.let { src ->
                src.text?.let { sb.append(it).append(' ') }
                src.contentDescription?.let { sb.append(it).append(' ') }
            }
        } catch (e: Exception) { }
        val label = sb.toString().trim()
        if (label.isEmpty()) return
        val cat = currentCategory
        val conv = if (cat == "chat" || cat == "social") currentConv else null
        TextLogger.logTap(this, db, label, pkg, cat, conv)
        TextLogger.extractUrls(label).forEach { TextLogger.logLink(this, db, it, pkg, cat, conv) }
    }

    /** Read the browser address bar (by known view id) and log the real URL being visited. */
    private fun captureBrowserUrl(pkg: String?) {
        if (!textCaptureEnabled || pkg == null) return
        val root = try { rootInActiveWindow } catch (e: Exception) { null } ?: return
        for (id in URL_BAR_IDS) {
            if (!id.startsWith(pkg)) continue
            try {
                val nodes = root.findAccessibilityNodeInfosByViewId(id)
                nodes?.forEach { n ->
                    val u = n.text?.toString()?.trim()
                    if (!u.isNullOrEmpty()) {
                        val url = if (u.contains("://")) u else "https://$u"
                        TextLogger.logLink(this, db, url, pkg, "web")
                    }
                }
            } catch (e: Exception) { }
        }
    }

    /** Walk the visible tree, logging chat-message text and any links found in it. */
    private fun harvestVisibleText(pkg: String?) {
        val root = try { rootInActiveWindow } catch (e: Exception) { null } ?: return
        val cat = classifyForeground()
        currentCategory = cat
        // Only harvest text where it is meaningful: chats (messages) and web (links/page text).
        if (cat != "chat" && cat != "web" && cat != "social") return
        // Read the conversation/contact name for chats, so each message carries who it was with.
        currentConv = if (cat == "chat" || cat == "social") readConvTitle(root, pkg) ?: currentConv else null
        val width = try { resources.displayMetrics.widthPixels } catch (e: Exception) { 0 }
        val lines = ArrayList<Pair<String, String?>>()
        try { collectTextLines(root, lines, 0, width) } catch (e: Exception) { }
        // An emoji picker / reaction bar (Instagram, WhatsApp) shows many single-emoji items at once.
        // They are UI, not messages - when a pass has 4+ emoji-only lines, drop all of them.
        val emojiOnly = lines.count { isEmojiOnly(it.first) }
        if (emojiOnly >= 4) lines.removeAll { isEmojiOnly(it.first) }
        for ((line, dir) in lines) {
            if (cat == "web") {
                TextLogger.extractUrls(line).forEach { TextLogger.logLink(this, db, it, pkg, cat) }
            } else {
                // Bubble alignment only means sent/received in a real chat; ignore it for reels/social.
                TextLogger.logMessage(this, db, line, pkg, cat, currentConv, if (cat == "chat") dir else null)
            }
        }
    }

    /** True when the text has no letters or digits at all (only emoji / symbols), e.g. "😂", "🐸". */
    private fun isEmojiOnly(t: String): Boolean {
        val s = t.trim()
        if (s.isEmpty() || s.length > 16) return false
        return s.none { Character.isLetterOrDigit(it) }
    }

    /** Read the open chat's contact/group name from its header, by known per-app view id. */
    private fun readConvTitle(root: AccessibilityNodeInfo, pkg: String?): String? {
        val ids = CHAT_TITLE_IDS[pkg] ?: return null
        for (id in ids) {
            try {
                val nodes = root.findAccessibilityNodeInfosByViewId(id) ?: continue
                for (n in nodes) {
                    val t = (n.text?.toString() ?: n.contentDescription?.toString())?.trim()
                    if (!t.isNullOrEmpty() && t.length in 1..80) return t
                }
            } catch (e: Exception) { }
        }
        return null
    }

    /** Collect non-editable leaf text lines (message bubbles, captions) with a best-effort direction
     *  from the bubble's horizontal position: right side = "out" (sent), left = "in" (received),
     *  middle = unknown (null). Bounded in size. */
    private fun collectTextLines(node: AccessibilityNodeInfo?, out: ArrayList<Pair<String, String?>>, depth: Int, width: Int) {
        if (node == null || depth > 40 || out.size > 120) return
        val n = node.childCount
        if (n == 0) {
            if (!node.isEditable) {
                val t = node.text?.toString()?.trim()
                if (!t.isNullOrEmpty() && t.length <= 1000) {
                    var dir: String? = null
                    if (width > 0) {
                        try {
                            val r = Rect(); node.getBoundsInScreen(r); val cx = (r.left + r.right) / 2
                            if (cx > width * 0.58) dir = "out" else if (cx < width * 0.42) dir = "in"
                        } catch (e: Exception) {}
                    }
                    out.add(Pair(t, dir))
                }
            }
        } else {
            for (i in 0 until n) collectTextLines(node.getChild(i), out, depth + 1, width)
        }
    }

    /** One reference screenshot the first time a game comes to the foreground. */
    private fun maybeShootGameReference(pkg: String?) {
        if (pkg == null || pkg == currentGamePkg) return
        currentGamePkg = pkg
        // Bypass the game-skip for this single shot so the parent has a visual of the
        // game; the app/time range itself is already in the usage log.
        captureAndUpload(instant = false, gameRef = true)
    }

    /** Does this tap's label look like a message/chat deletion? */
    private fun isDeleteAction(event: AccessibilityEvent): Boolean {
        val sb = StringBuilder()
        event.text?.forEach { sb.append(it).append(' ') }
        event.contentDescription?.let { sb.append(it).append(' ') }
        try {
            event.source?.let { src ->
                src.text?.let { sb.append(it).append(' ') }
                src.contentDescription?.let { sb.append(it).append(' ') }
            }
        } catch (e: Exception) { }
        val t = sb.toString().lowercase()
        return DELETE_WORDS.any { t.contains(it) }
    }

    /**
     * A deletion just happened. Preserve evidence as 8 ★-important shots sharing one
     * group id: the DELETE_BEFORE most recent already-uploaded shots (the "before"), the
     * delete moment now, and two more just after (the OS caps screenshots at ~1/sec).
     */
    private fun handleDelete() {
        val groupId = System.currentTimeMillis()
        starRecentShots(DELETE_BEFORE, groupId)
        captureAndUpload(instant = false, starGroup = groupId)
        handler.postDelayed({ captureAndUpload(instant = false, starGroup = groupId) }, 1_200)
        handler.postDelayed({ captureAndUpload(instant = false, starGroup = groupId) }, 2_400)
    }

    /** Flag the n most recent screenshots important and tag them with the delete group. */
    private fun starRecentShots(n: Int, groupId: Long) {
        // v1.50: recent shots may still be waiting in the per-minute bundle, or inside a stored bundle.
        try { ShotBuffer.markRecent(this, db, n, groupId) } catch (e: Exception) { Log.w(TAG, "star-before failed", e) }
    }

    override fun onInterrupt() {}

    /** Permanent, visible indicator that screen monitoring is active. */
    private fun showIndicator() {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Screen monitoring", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val n = NotificationCompat.Builder(this, CHANNEL)
            .setContentTitle("Family Safety — screen monitoring on")
            .setContentText("Screen snapshots are shared with your parent.")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .build()
        nm.notify(NOTIF_ID, n)
    }

    private val shotRunnable = object : Runnable {
        override fun run() {
            captureAndUpload(instant = false)
            // Re-pick the interval each tick so a chat/video on screen is shot faster than
            // an idle home screen, without having to restart the timer on every app switch.
            if (periodicEnabled && intervalMs > 0) handler.postDelayed(this, effectiveInterval())
        }
    }

    private fun scheduleNext(initial: Boolean) {
        handler.removeCallbacks(shotRunnable)
        if (!periodicEnabled || intervalMs <= 0) return
        handler.postDelayed(shotRunnable, if (initial) 1_500L else effectiveInterval())
    }

    private fun screenOn(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isInteractive
    }

    private fun captureAndUpload(instant: Boolean, gameRef: Boolean = false, starGroup: Long? = null) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        if (!screenOn()) return

        // Work out what's on screen (chat / call / reel / video / web / game) at capture
        // time, on-device — no cloud, no image analysis. Reels & videos get a shorter life.
        val category = classifyForeground()
        val fgPkg = try { rootInActiveWindow?.packageName?.toString() } catch (e: Exception) { null }

        // Skip AUTOMATIC capture while a game is in the foreground — saves battery and
        // storage. Exceptions: a manual "Capture now" burst (instant), the single game
        // reference shot (gameRef), and deletion-evidence shots (starGroup).
        if (!instant && !gameRef && starGroup == null && category == "game") return

        val now = System.currentTimeMillis()
        if (now - lastShot < MIN_GAP_MS) return
        lastShot = now

        takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor,
            object : TakeScreenshotCallback {
                override fun onSuccess(result: ScreenshotResult) {
                    try {
                        val buffer = result.hardwareBuffer
                        val bmp = Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)
                            ?.copy(Bitmap.Config.ARGB_8888, false)
                        buffer.close()
                        if (bmp != null) ShotUploader.upload(
                            this@CaptureAccessibilityService, db, bmp, instant, category,
                            important = starGroup != null, deleteGroup = starGroup,
                            pkg = fgPkg
                        )
                    } catch (e: Exception) {
                        Log.w(TAG, "screenshot convert/upload failed", e)
                    }
                }

                override fun onFailure(errorCode: Int) {
                    Log.w(TAG, "takeScreenshot failed: $errorCode")
                }
            })
    }

    /**
     * On-device classification of what's on screen, from the foreground app's package and a
     * little of its visible text — no cloud, no image analysis. Returns one of:
     * call, chat, reel, video, web, social, other. Used so the dashboard can show the context
     * and so reels/videos (not important) are auto-cleaned sooner than everything else.
     */
    private fun classifyForeground(): String {
        val root = try { rootInActiveWindow } catch (e: Exception) { null } ?: return "other"
        val pkg = root.packageName?.toString() ?: ""
        if (isGame(pkg)) return "game"
        val sb = StringBuilder()
        var hasEditable = false
        try { hasEditable = scanNode(root, sb) } catch (e: Exception) { }
        val text = sb.toString().lowercase()

        // An active call looks the same across apps — detect it from the words on screen.
        if (text.contains("ongoing call") || text.contains("incoming call") ||
            text.contains("calling") || text.contains("end call") ||
            text.contains("tap to return to call") || text.contains("video call")
        ) return "call"

        return when (pkg) {
            "com.google.android.youtube" -> if (text.contains("shorts")) "reel" else "video"
            "com.zhiliaoapp.musically", "com.ss.android.ugc.trill" -> "reel"
            "com.netflix.mediaclient", "com.amazon.avod.thirdpartyclient",
            "in.startv.hotstar", "com.mxtech.videoplayer.ad",
            "com.google.android.apps.youtube.music" -> "video"
            "com.instagram.android" ->
                if (hasEditable) "chat"
                else if (text.contains("reel")) "reel" else "social"
            "com.snapchat.android" -> if (hasEditable) "chat" else "social"
            "com.whatsapp", "com.whatsapp.w4b", "org.telegram.messenger",
            "org.thoughtcrime.securesms", "com.facebook.orca", "com.facebook.mlite",
            "jp.naver.line.android", "com.viber.voip", "com.imo.android.imoim",
            "com.imo.android.imoimbeta" -> "chat"
            "com.android.chrome", "com.chrome.beta", "org.mozilla.firefox",
            "com.microsoft.emmx", "com.opera.browser", "com.brave.browser",
            "com.sec.android.app.sbrowser" -> "web"
            else -> "other"
        }
    }

    /**
     * Is this package a game? Read from the app's declared category (CATEGORY_GAME, set
     * by the app's manifest or the Play Store) plus the legacy FLAG_IS_GAME. Result is
     * cached per package so this costs one PackageManager lookup per app, not per tap.
     */
    private fun isGame(pkg: String?): Boolean {
        if (pkg.isNullOrEmpty() || pkg == packageName) return false
        gameCache[pkg]?.let { return it }
        val result = try {
            val ai = packageManager.getApplicationInfo(pkg, 0)
            @Suppress("DEPRECATION")
            ai.category == ApplicationInfo.CATEGORY_GAME ||
                (ai.flags and ApplicationInfo.FLAG_IS_GAME) != 0
        } catch (e: Exception) { false }
        gameCache[pkg] = result
        return result
    }

    /** Collect a little visible text and note whether a compose/edit field exists. Bounded. */
    private fun scanNode(node: AccessibilityNodeInfo?, sb: StringBuilder): Boolean {
        if (node == null || sb.length > 2000) return false
        var editable = node.isEditable
        node.text?.let { sb.append(it).append(' ') }
        node.contentDescription?.let { sb.append(it).append(' ') }
        val n = node.childCount
        for (i in 0 until n) {
            if (scanNode(node.getChild(i), sb)) editable = true
        }
        return editable
    }

    /** Live-read the parent's auto-capture interval (0 = off). */
    private fun listenForSettings() {
        settingsReg = db.collection("devices").document(Config.deviceId(this))
            .addSnapshotListener { snap, _ ->
                if (snap == null) return@addSnapshotListener

                // Click-capture toggle. Read first, so it still updates even when the
                // interval below is unchanged or absent. Defaults ON when the field
                // isn't set.
                clickCaptureEnabled = snap.getBoolean("captureOnClick") ?: true
                // Text/URL capture toggle. Defaults ON.
                textCaptureEnabled = snap.getBoolean("captureText") ?: true
                // Fast chat/video interval (ms). Defaults to DEFAULT_CHAT_INTERVAL_MS; the
                // OS ~1/sec screenshot cap still applies as the hard floor.
                // Daily automatic-screenshot cap set from the dashboard (0/absent = default).
                ShotFilter.dailyCap = (snap.getLong("dailyShotCap") ?: 0L).toInt()
                // Rolling per-interval cap (shots per 10 min); 0/absent = default.
                ShotFilter.intervalCap = (snap.getLong("intervalShotCap") ?: 0L).toInt()
                snap.getLong("chatCaptureIntervalMs")?.let {
                    chatIntervalMs = if (it > 0) it else DEFAULT_CHAT_INTERVAL_MS
                }

                val v = snap.getLong("captureIntervalMs") ?: return@addSnapshotListener
                // Only restart the timer when the interval actually changed — the device
                // doc updates constantly (location, etc.) and we must not keep resetting.
                if (v == intervalMs) return@addSnapshotListener
                intervalMs = v
                periodicEnabled = v > 0
                scheduleNext(initial = true)
            }
    }

    /** Honour the dashboard "Capture now" burst command. */
    private fun listenForCommands() {
        commandsReg = db.collection("devices").document(Config.deviceId(this))
            .collection("commands")
            .whereEqualTo("done", false)
            .addSnapshotListener { snap, _ ->
                snap?.documents?.forEach { doc ->
                    if (doc.getString("type") == "burst") {
                        val count = (doc.getLong("count") ?: 12L).toInt()
                        val gap = doc.getLong("intervalMs") ?: 1_000L
                        doc.reference.update("done", true)
                        runBurst(count, maxOf(gap, MIN_GAP_MS))
                    }
                }
            }
    }

    private fun runBurst(count: Int, gap: Long) {
        var i = 0
        val r = object : Runnable {
            override fun run() {
                captureAndUpload(instant = true)
                i++
                if (i < count) handler.postDelayed(this, gap)
            }
        }
        handler.post(r)
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        handler.removeCallbacks(shotRunnable)
        settingsReg?.remove()
        commandsReg?.remove()
        getSystemService(NotificationManager::class.java).cancel(NOTIF_ID)
        SecurityLog.noteAccessibility(applicationContext, false)   // service turned off = direct tamper signal
        return super.onUnbind(intent)
    }
}

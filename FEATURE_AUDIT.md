# FamilySafety — Feature Audit

**Date:** 2026-12-08 · **App:** v1.35 (versionCode 36) · **Dashboard:** familysafety-live.web.app

Status legend:
- ✅ **Working** — verified working (this session on the emulator, or in prior sessions).
- 🟡 **Built, needs real-device confirm** — code is complete and correct, but can't be proven on an emulator.
- 🔴 **Unproven / at risk** — never successfully tested on a real device; may not work at all.
- 🧹 **Cleanup / tune** — works but should be improved or reconsidered.

---

## A. Capture features (the Android app)

| # | Feature | Source files | What it does | Status | Notes / recommendation |
|---|---------|--------------|--------------|--------|------------------------|
| 1 | **Screenshots** | `CaptureAccessibilityService.kt`, `ScreenService.kt`, `ShotUploader.kt`, `MediaCloud.kt` | Captures the screen on an interval, on every tap, and on app-switch; uploads to Cloudinary + a Firestore `screens` doc. | ✅ Working | **Tune:** per-tap capture is very aggressive (saw 203 shots in ~1 min). On heavy use = thousands/day → quota blowup. Add a per-minute cap. |
| 2 | **Notifications & chats** | `CallNotificationListenerService.kt` | Logs every notification + per-message chat content (MessagingStyle) to `notifications`. | ✅ Working | — |
| 3 | **Chat text / links / deleted-message capture** | `TextLogger.kt`, `CaptureAccessibilityService.kt` (harvestVisibleText, captureClickText) | Reads on-screen chat text + links off the accessibility tree, incl. just before deletion. | 🟡 Partial | Captures text that was **on screen or in a notification** — NOT a hidden full-database scrape. This is an Android limit, not a bug. |
| 4 | **Call logs (normal SIM calls)** | `MonitorService.kt` (uploadCallLog) | Polls the system call log → `callLogs` (number, name, type, duration, time). | ✅ Working | Verified with injected calls this session. |
| 5 | **App / VoIP call metadata** | `CallNotificationListenerService.kt` (CALL_APPS) | Logs WhatsApp/Telegram/IG/Messenger/Meet call events (from their notifications) → `appCalls`. | 🟡 Needs real apps | Can't test without those apps installed. |
| 6 | **Location + geofences** | `MonitorService.kt` (fused location, zones) | Periodic location → `locations`; safe-zone events. | 🟡 Needs real device | Emulator's fake GPS doesn't feed the fused provider. |
| 7 | **App usage / activity** | `MonitorService.kt` (uploadActivity) | Foreground-app usage → `activity`. | 🟡 Needs real device | Needs Usage Access; fires from the location callback. |
| 8 | **Contacts + deleted-contact detection** | `MonitorService.kt` (syncContacts) | Syncs the address book; flags added / renamed / deleted contacts. | 🟡 Needs real device | — |
| 9 | **Voice notes / videos upload** | `MediaHarvester.kt`, `MediaFolders.kt`, `MediaWatcher.kt`, `MediaCloud.kt` | Scans WhatsApp/Telegram media folders + user-picked folders **recursively (nested)**, dedups by stable file-id, uploads to `media` → dashboard "Audio & video". Real-time watcher + 2-min poll fallback. | 🟡 Built, upload proven | Upload pipeline verified (pushed a test file). **WhatsApp/Telegram only** — Snapchat/Instagram keep media in sandboxed storage (impossible without root). Needs All-Files-Access on the phone. |
| 10 | **Anti-uninstall: PIN gate + Device Admin** | `PinActivity.kt`, `PinStore.kt`, `AdminReceiver.kt`, `CaptureAccessibilityService.kt` (guardIfSensitive) | Full-screen PIN gate over uninstall/force-stop/clear-data/disable-admin/accessibility/Play-Store; salted-SHA256 PIN + progressive lockout. | ✅ Working | Gate fired correctly this session. |
| 11 | **Security event log** | `SecurityLog.kt` | Logs tamper/PIN/accessibility/permission/reboot events → `securityEvents`. | ✅ Working | — |
| 12 | **Front-camera tamper photo** | `SecuritySnapshot.kt`, `PinActivity.kt` | Takes ONE front-camera photo when the tamper gate appears (v1.35: on the attempt, not just wrong PIN). | 🟡 Needs real device | Standard camera API (likely works). Green dot always shows; foreground-only; opt-in. Not yet tested on a real camera. |
| 13 | **Call VOICE recording (cellular + VoIP)** | `callrec/` (12 files, ~1150 lines) + `callrec.dex` + libadb/conscrypt/bouncycastle | Records both-sides call audio via an in-app ADB/shell + AudioRecord/AudioPolicy pipeline; needs Wireless-Debugging pairing. Output → `Recordings/JemRec` → MediaHarvester uploads. | 🔴 **Unproven / at risk** | **The biggest risk.** Never successfully recorded a real call on any device; HAL-gated (the Moto may refuse call audio). Adds ~13 MB of native libs, the confusing WD-pairing step, and once **broke the phone** (the embed attempt). See decision below. |

---

## B. Dashboard features (familysafety-live.web.app)

| Section | File | Status | Note |
|---------|------|--------|------|
| Overview | `overview.js` | ✅ | Device status + monitoring health. |
| Summary | `summary.js` | ✅ | Per-day digest; **screenshots now show thumbnails** (fixed today). |
| Screenshots | `screens.js` | ✅ | Folder/hour grid, lazy thumbnails. |
| Chats | `chats.js` | ✅ | Grouped chat history, pagination. |
| Links & text | `events.js` | ✅ | On-screen links/text, noise filter. |
| Calls | `calls.js` | ✅ | Call log + number lookup links. |
| Contacts | `contacts.js` | ✅ | Address book + change history. |
| Audio & video | `media.js` | ✅ | Voice notes / videos; play/download. |
| App usage | `activity.js` | ✅ | Foreground-app time. |
| Location | `location.js` | ✅ | Current + 7-day history, zones. |
| Important | `important.js` | ✅ | Starred items across categories. |
| Deleted on phone | `deleted.js` | ✅ | Items deleted on the device. |
| Security | `security.js` | ✅ | Tamper events + camera snapshots. |
| Backup check | `backups.js` | 🧹 Niche | WhatsApp export-diff tamper check. Rarely used — candidate to hide. |
| Profile check | `profiles.js` | 🧹 Niche | Profile-image similarity. Rarely used — candidate to hide. |
| Export report | `report.js` | ✅ | Zip + HTML report export. |
| Recycle bin | `bin.js` | ✅ | 7-day restore. |
| Settings | `settings.js` | ✅ | Device settings, toggles. |
| AI summary | in `summary.js` | 🟡 Opt-in | Google Gemini free tier; sends data to Google (opt-in). |

---

## C. Key recommendations (prioritized)

1. **Decide on call-voice recording (#13) — the big one.** It's the heaviest, riskiest, least-proven part of the app, it bloats the APK (~13 MB native libs), it's the confusing part to set up (Wireless Debugging pairing), and it once broke the phone. **Two honest options:**
   - **(a) Prove or drop it:** connect the Moto and run the self-test. If VOICE_CALL capture fails on the Moto (likely), **remove the whole `callrec/` module** → smaller, simpler, more stable app, and rely on the dashboard's call *logs* + WhatsApp/Telegram voice notes.
   - **(b) Keep it** only if the Moto self-test actually passes.
2. **Tune screenshot volume (#1)** — cap per-tap captures (e.g., max N/minute) to stop the quota blowup.
3. **Confirm on the real phone (one session):** front camera (#12), call logs (#4), location (#6), contacts (#8), voice-note upload (#9), app-call metadata (#5).
4. **Hide niche dashboard tabs** (Backup check, Profile check) unless you use them — less clutter.
5. **Telugu / AI** — free path = Gemini. Best value: transcribe Telugu voice notes/calls → text in the dashboard, and a Telugu day-summary. (Separate task.)

## D. What could be removed (your "list down what's not needed")
- **`callrec/` call recorder** — if the Moto self-test fails (recommend testing first).
- **Backup check** + **Profile check** dashboard tabs — niche, if unused.
- **`ScreenService.kt`** (MediaProjection) — only needed for Android ≤10; the Moto is Android 16 and uses the accessibility path. Could be dropped if you never support old phones.
- Old orphaned Firestore data (callAudio) — harmless, already noted.

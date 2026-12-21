# FamilySafety — Architecture & Compatibility Inspection

**Scope:** source review only. Nothing was modified, built, or deployed. Paths are relative to `D:\Project\FamilySafety`.
**Date:** 2026-12-09

## 1. Framework & language

- **Native Android app**, written in **Kotlin** (all `app/src/main/java/com/example/familysafety/*.kt`).
- Build system: **Gradle (Kotlin DSL)** — `app/build.gradle.kts`.
  - `compileSdk 37`, `targetSdk 37`, `minSdk 26`, `versionName 1.36` / `versionCode 37`, `applicationId com.example.familysafety`.
  - Firebase BoM `34.19.0` (Firestore, Auth, Storage), Play Services Location `21.3.0`, Kotlin coroutines `1.8.1`, Java 11 source/target.
- **Backend is Firebase** (Firestore + Auth), plus **Cloudinary** as an image/video CDN.
- Separate **web dashboard** (parent view): vanilla JS + Firebase compat SDK. Two copies — single-file `dashboard/public/index.html` and modularized `dashboard-live/public/js`. Not an Android component.

## 2. Screenshot & notification capture

**Screenshots — two independent paths, both feeding a shared uploader:**
- `ScreenService.kt` — `MediaProjection` foreground service (`foregroundServiceType="mediaProjection"`). Needs one-time consent; captures a downscaled virtual-display frame. Live-reads interval from `devices/{id}.captureIntervalMs`, honors `commands` "burst".
- `CaptureAccessibilityService.kt` — `AccessibilityService.takeScreenshot()` (Android 11+). No re-consent, shows a permanent ongoing notification. Triggers: periodic timer, taps, window-state changes; faster cadence for chat/call/video; on-device foreground classification; a "delete"-tap evidence burst; browser URL-bar reads; chat-text/link harvesting via `TextLogger.kt`. Also hosts a PIN self-protection gate.
- Both call `ShotUploader.upload()` → 720px WebP to Cloudinary (unsigned preset), with a base64-in-Firestore fallback (`screens` + `screenFull`), plus an hourly folder index.

**Notification capture:**
- `CallNotificationListenerService.kt` — `NotificationListenerService`. Logs every notification to `devices/{id}/notifications`, parses `MessagingStyle` into per-message docs (sender/direction/group/images), and records VoIP "app calls" (metadata only) to `appCalls`. Best-effort image extraction → `notifImages`.

## 3. Backend upload mechanism

- **Firestore** under `devices/{deviceId}/…`: `screens`, `screenFull`, `hours`, `notifications`, `notifImages`, `appCalls`, `callLogs`, `locations`, `media`, `securityEvents`, `commands`, plus the device doc (`captureIntervalMs`, `lastSeen/lastLat/lastLng`, `health`, settings flags). Writes use the Firestore client SDK, queued offline.
- **Cloudinary** (cloud `isytujm2`, unsigned preset `familysafety`): screenshots via `ShotUploader.kt`; audio/video via multipart streaming in `MediaCloud.kt` (≤40 MB). Media discovered by `MediaHarvester.kt`/`MediaFolders.kt`, with a base64-chunk Firestore fallback.
- `firebase-storage` is a dependency but the live path is Cloudinary + Firestore (free tier).
- **PC maintenance job** `maintenance/fs_maintenance.py`: retention, base64→Cloudinary migration, CDN trash processing; authenticates via Identity Toolkit REST using the same account.

## 4. Permissions & app configuration (`AndroidManifest.xml`)

- **Location:** `ACCESS_FINE/COARSE/BACKGROUND_LOCATION`, `FOREGROUND_SERVICE_LOCATION`.
- **Capture/notif:** `FOREGROUND_SERVICE_MEDIA_PROJECTION`, `POST_NOTIFICATIONS`; accessibility + notification-listener services bound by their system permissions.
- **Call/contacts:** `READ_CALL_LOG`, `READ_CONTACTS`, `PACKAGE_USAGE_STATS`.
- **Storage (media harvest):** `MANAGE_EXTERNAL_STORAGE` + `READ_EXTERNAL_STORAGE` (maxSdk 32).
- **Lifecycle/self-protection:** `RECEIVE_BOOT_COMPLETED` (`BootReceiver.kt`), `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, device-admin receiver (`AdminReceiver.kt`), PIN gate (`PinActivity.kt`/`PinStore.kt`).
- `allowBackup="true"` with custom backup/data-extraction rules. No `RECORD_AUDIO`/`READ_PHONE_STATE` (call-audio removed in v1.9).

**Compatibility note:** `minSdk 26` but core features are gated to **Android 11+ (API 30/R)** — `takeScreenshot()`, `MANAGE_EXTERNAL_STORAGE`, WebP-lossy. On API 26–29 the accessibility-screenshot and all-files media paths are no-ops. `targetSdk 37` is aggressive (assumes a preview toolchain).

## 5. Authentication & API configuration

- **Single shared Firebase account**, email/password. Every writer signs in with the same hardcoded credentials via `signInWithEmailAndPassword(Config.LOGIN_EMAIL, Config.LOGIN_PASSWORD)`:
  - `MainActivity.kt:289`, `MonitorService.kt:239`, `CallNotificationListenerService.kt:388`, `SecurityLog.kt:55`.
  - Capture/upload writers gate on `FirebaseAuth…currentUser != null` (`ShotUploader.kt:46`, `ScreenService.kt:289`, `MediaHarvester.kt:62`, `TextLogger.kt:127`).
- Firebase project config in `app/google-services.json` (git-ignored).
- Cloudinary config: **unsigned preset + cloud name hardcoded** in `ShotUploader.kt:32-33` and `MediaCloud.kt:22-23` (unsigned uploads need no key). The Cloudinary **API secret** lives only server-side in the maintenance config.
- Device identity: random per-install UUID in SharedPrefs (`Config.kt:26`) — not an auth factor, just a document key.

## 6. Potential hardcoded credentials (locations only — values not reproduced)

| # | Secret | Location | Notes |
|---|--------|----------|-------|
| 1 | Firebase account **email + password** (plaintext `const val`) | `Config.kt:12`, `Config.kt:15` | Compiled into every APK; git-ignored but shipped in the binary. |
| 2 | Same password referenced at sign-in | MainActivity:289, MonitorService:239, CallNotificationListenerService:388, SecurityLog:55 | Uses the constants from #1. |
| 3 | Firebase **API key** / project identifiers | `app/google-services.json` (`client.api_key.current_key`) | Standard Firebase client config; not secret alone, but present in the APK. |
| 4 | Cloudinary **api_key + api_secret** | `maintenance/config.json` (keys `api_key`, `api_secret`) | True secret; PC-side only, git-ignored. Should be regenerated. |
| 5 | Cloudinary cloud name + unsigned preset | ShotUploader.kt:32-33, MediaCloud.kt:22-23 | Not secret (unsigned uploads), but hardcoded. |

`.gitignore` correctly excludes #1, #3, #4 and `local.properties`. The exposure for #1/#3 is the **compiled APK**, not the repo.

## 7. Improving device authentication without breaking authorized uploads

Core weakness: **one shared email/password, embedded in the APK, with full read/write to every device's data.** Anyone who extracts it can read or forge all children's data. Constraint: every write depends on `currentUser != null` from that one sign-in, so changes must preserve a valid `FirebaseAuth` session.

1. **Rotate + move the password out of source (lowest effort).** Inject at build time (`BuildConfig`/Gradle property) instead of a `const val`. Doesn't fix APK extraction, but removes it from source and eases rotation.
2. **Anonymous Auth + per-device UID (recommended balance).** Code already anticipates this (`Config.kt:22-23`). Swap each `signInWithEmailAndPassword(...)` for `signInAnonymously()`, persist the UID, and add **Firestore Security Rules** scoping each device to its own `devices/{uid}/…`. Removes the shared password from the client; needs a data-path migration for existing UUID-keyed docs.
3. **Firebase App Check + custom provisioning token (strongest).** Play Integrity App Check + a one-time enrollment code minting per-device custom tokens via a Cloud Function. Highest effort (needs a server / Blaze).

**Cross-cutting prerequisite for 2 & 3:** today there are effectively **no Firestore Security Rules enforcing per-device isolation**. Any per-device identity must be paired with rules, or devices could still read each other's data. The maintenance script authenticates as the admin account and keeps working under rules that grant that account broad access.

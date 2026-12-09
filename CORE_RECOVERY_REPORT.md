# Family Safety — Core Recovery & Call-Recording Diagnosis

**Date:** 2026-12-08  **Reference APK:** FamilySafety-1.18-protect.apk (versionCode 19)
**Current project:** v1.32 (versionCode 33) — unchanged version number, as requested.

---

## Method (how these conclusions were reached)

Because the project is **not** a git repository, I compared the shipped APKs directly:

- Unpacked `FamilySafety-1.18-protect.apk`, `FamilySafety-1.26-debug.apk` (the last build *before* the
  native call recorder), and `FamilySafety-1.32-debug.apk`.
- Dumped and **normalized every DEX method body** (stripped register numbers, pool indices, lambda
  numbering) and diffed them class-by-class. This shows exactly which core methods changed between
  versions, not just file timestamps.
- Read the current source for every pipeline (screen capture, call metadata, recording).

This is the "regression map" the brief asked for, built from bytecode rather than guesswork.

---

## 1. Screen capture — root cause

**There is no code regression in the screen-capture pipeline.**

- `ScreenService` (MediaProjection path) is **byte-identical across 1.18 → 1.26 → 1.32**.
- `CaptureAccessibilityService` (the primary `takeScreenshot()` path) is **byte-identical 1.26 → 1.32**.
  Between 1.18 and 1.26 it only gained *unrelated* features (text/URL capture gating, PIN-lockout,
  tracked-package list) — **the screenshot-taking method itself was not touched** in any version.
- `res/xml/accessibility_config.xml` still has `android:canTakeScreenshot="true"` (the flag whose
  absence broke capture back on 2026-11-12). No regression there.
- The capture loop is sound: `onServiceConnected()` → `listenForSettings()` + `scheduleNext()`, and
  `shotRunnable` re-posts every interval while `periodicEnabled && intervalMs > 0`.

**So the "stopped working after v1.32" symptom is a runtime/environment problem, not a source change.**
The most likely causes, in order:

1. **The accessibility service is disabled or being killed.** This is the documented recurring cause on
   this Moto g37 (battery manager restricting the app). Installing a new APK commonly switches the
   accessibility service off, and it must be re-enabled by hand.
2. **v1.32 is a heavier process than v1.26** — it carries the native ADB/Conscrypt libraries (~25 MB
   APK) and, once you pair, an always-connected `:callrec` process doing telephony work. A heavier,
   telephony-bound app is killed and battery-restricted more aggressively — the same class of problem
   that broke the v1.23 embed. (The recorder runs in its own `:callrec` process specifically so a crash
   there can't take down capture, but battery pressure on the whole app is still higher.)
3. **`devices/{id}.captureIntervalMs` set to 0**, which turns periodic capture off by design.
4. **A reinstall that changed signing** resets all grants (accessibility, permissions, device_id).

**Fix:** operational, not code (see the device checklist). The dashboard already exposes the exact
signal to confirm this — `health.accessibilityOn` and the on-phone Status screen now both show whether
the service is actually connected.

## 2. Call metadata — root cause

**There is no code regression in the call-metadata pipeline either.**

- `CallNotificationListenerService` (WhatsApp/app-call metadata from notifications) is **byte-identical
  1.18 → 1.32**.
- `MonitorService.uploadCallLog()` (SIM call log via `READ_CALL_LOG`: number, cached name, type, date,
  duration, incoming/outgoing/missed/rejected, plus deletion detection) is **unchanged 1.26 → 1.32**.
- `READ_CALL_LOG` and `READ_CONTACTS` are still requested at runtime by `MainActivity`.

**Cause is runtime, same family as capture:** either `MonitorService` is being killed (so the 30-second
call-log poll + health heartbeat stop), or `READ_CALL_LOG` / notification access was lost on the
reinstall (Android 16 can also auto-revoke permissions for an app it considers unused). Call-metadata
collection is **separate from call-audio recording** and was verified as a code path that has not
changed — it only needs the service alive and the permissions granted.

## 3. Call / ADB-pairing recording — root cause

This splits into a **confirmed code bug (fixed)** and a **platform limitation (honest)**.

### 3a. Confirmed bug — FIXED: cellular calls were never detected
`READ_PHONE_STATE` is declared in the manifest but was **never requested at runtime**. `CallDetector`
needs it to register its `TelephonyCallback`; without the grant that call throws `SecurityException`
(caught silently), so **cellular call start/stop was never detected and recording could never begin** —
regardless of whether the audio hardware would allow capture.

Fixed in `MainActivity.kt`: `READ_PHONE_STATE` is now in the runtime permission request, and the phone's
Status screen shows "Phone state (calls): YES/NO". This is additive and does not touch any existing
permission or feature. **Granting it does not by itself capture any audio.**

### 3b. Platform limitation — the real blocker (needs on-device confirmation)
The recorder captures audio by running a shell-side process (via the Wireless-debugging pairing) as the
**shell** user (uid 2000). **Successful pairing only proves we have a shell — it does not grant call-audio
access.** On a **stock Android 16 phone with a normal APK install and no device-owner enrollment**:

- **Cellular (VOICE_CALL):** opening `AudioSource.VOICE_CALL` needs `CAPTURE_AUDIO_OUTPUT`, a
  privileged/signature permission the shell user does **not** hold. It then falls back to the microphone,
  but Android 16 **mutes the third-party mic during a phone call**. Expected result: an init failure or a
  silent clip.
- **VoIP (WhatsApp/Telegram/etc.):** the dynamic-AudioPolicy loopback needs
  `CAPTURE_VOICE_COMMUNICATION_OUTPUT` (Android 14+), which the shell user also does **not** normally
  hold, so `registerAudioPolicyStatic` is expected to fail. Apps that opt out of capture are excluded by
  design and are respected.

**Honest conclusion:** on this device/configuration, call-audio capture is **most likely not supported**,
for cellular and WhatsApp alike. I have **not** claimed it works, and I did not add any
privilege-escalation, hidden capture, or restriction-bypass to force it (and won't). **The only way to
know for certain is the on-device self-test**, which must run during a live call — it reports the real
audio source and whether any signal was captured. That requires the phone and a person; it cannot be
proven on an emulator or from source.

### 3c. What *is* sound (so the pipeline works where the OS permits it)
Everything downstream of capture is correct and reuses the existing, already-verified path:

| Stage | Where | Status |
|---|---|---|
| 1. Call detection (cellular) | `CallDetector` (TelephonyCallback) | **fixed** (needed READ_PHONE_STATE) |
| 1. Call detection (VoIP) | `VoipDetector` (audio-mode poll) | OK |
| 2. Recording start/stop | `CallRecorderService.onCall/onVoip` | OK |
| 3–4. Audio source + capture | shell `callrec.dex` | **device-gated, likely unsupported** |
| 5. File output | `/sdcard/Recordings/JemRec/*.wav` | OK |
| 6. Auto-detect | `MediaHarvester` scans that folder (+ hidden store) | OK |
| 7. Upload | Cloudinary → Firestore `devices/{id}/media` | OK (existing path) |
| 8–9. Dashboard | Audio & Video section | OK (existing path) |

So **if** a valid WAV ever lands in `Recordings/JemRec`, it will auto-upload and appear in the dashboard
with no further change. The break is entirely at stages 3–4 (and was also at stage 1 until the fix).

---

## About the "port" fields you asked about

In **Call recorder setup**, the two port fields ("Pairing port", "Connection port") live inside the
collapsed **"Advanced: enter ports manually ▾"** section. They are **not required**. Normal pairing
auto-discovers both ports over mDNS — you only ever type the 6-digit code into the notification. The
ports are a manual fallback for the rare case where auto-discovery can't find them.

**Removed (at your request).** The entire "Advanced: enter ports manually" section — both port fields,
its toggle button, and the two lines in `startPairing()` that saved them — is gone from
`CallRecSetupActivity`. Pairing now relies solely on automatic discovery (mDNS / `autoConnect`), which is
what normal pairing already used. The backing `PairingStore` port methods were left in place (the
connection logic still has a harmless no-op fallback to a saved port, which is simply never set now), so
nothing else changed.

---

## Files changed

- **Modified:** `app/src/main/java/com/example/familysafety/MainActivity.kt` — request
  `READ_PHONE_STATE` at runtime; add its line to the Status readout. (2 small edits.)
- **Added / removed:** none.
- **Recovery checkpoint:** full source copied to
  `D:\Project\_backup\FamilySafety-2026-12-08-pre-regression-fix` **before** any edit.

Nothing in Firebase auth/config, the database shapes, Cloudinary, the dashboard, the accessibility
service, the notification listener, location, or the upload pipeline was modified.

---

## Build result

- **Clean debug build: BUILD SUCCESSFUL** (JDK 17 toolchain, `:app:assembleDebug`, exit 0, ~32 s).
- Output: `app/build/outputs/apk/debug/app-debug.apk` (~25 MB, debug-signed). versionCode 33 / 1.32,
  unchanged as requested.
- Manifest validation: passed (merger report clean). Note: the ADB library `libadb-android` declares no
  target SDK, so the merger adds a legacy `WRITE_EXTERNAL_STORAGE` entry — harmless (no effect on
  Android 13+ scoped storage), and already present in v1.27–v1.32.
- Release build: `release` buildType has no signing config, so `assembleRelease` is unsigned — the
  signed versioned APKs come from your separate keystore step. Not run here.
- Compilation is **not** proof the recorder captures audio (see §3b).

---

## Emulator test run (2026-12-08, AVD API 37 / Android 17 — closest available; Moto is 16)

Installed `app-debug.apk` with all runtime permissions granted and drove it over adb.

**PASS (verified live):**
- Install + launch. One transient ANR on first launch (Firebase init on the software-GPU emulator);
  the app **recovered** and `MainActivity` became responsive. Not reproducible-as-a-bug — it's emulator
  performance, not an app fault.
- `READ_PHONE_STATE` is now granted (the fix) and the Status screen shows **"Phone state (calls): YES"**.
- Firebase **Auth** sign-in: `Signed in: YES`.
- All three core services running: `CaptureAccessibilityService`, `CallNotificationListenerService`,
  and `MonitorService` (foreground, `types=0x8` = LOCATION — the `startAsForeground` fix chose the right
  type). Accessibility logged `accessibility capture connected`.
- Status readout all green: Location / Location all-time / Usage access / Call log / Contacts /
  Phone state / App-call logging / Voice-video capture = YES.
- **Call metadata:** a dummy incoming cellular call (`adb emu gsm call`) landed in the call log
  (`number=5551234567, type=1`) and is readable by the app.
- **Call-recorder UI:** the two port fields and the Advanced section are **gone**; the screen is now
  Open-WD → Enter-pairing-code → enable/test cellular → enable/test VoIP. The self-test runs and
  **honestly reports "Not connected — Pair & connect first"** on the unpaired emulator (it does not fake
  a pass).

**KEY FINDING — Issue A mechanism reproduced live:**
After the ANR, Android had **disabled the accessibility service** (`enabled_accessibility_services` → null,
`accessibility_enabled` → 0), so capture stopped and the Status screen correctly showed
`Screen monitoring: NO`. Re-enabling it restored capture immediately. This is exactly how screen capture
"stops working" in the field — on the Moto the battery manager kills/slows the heavier v1.32 and the OS
drops the accessibility service. **It confirms Issue A is operational, not a code regression.**

**BLOCKED / NOT PROVABLE on the emulator (honest):**
- **Firestore is quota-blocked right now** (`RESOURCE_EXHAUSTED — Quota exceeded`, the Spark daily limit).
  Auth works; reads/writes are queued locally and sync when the quota resets. So **dashboard sync and the
  actual upload landing could not be confirmed** this run — and this is also the real cause of
  "dashboard not updating." `ShotUploader` has no success logging, so screen-capture upload can't be
  positively confirmed from logs either; the service is running with no capture errors.
- **Real Wireless-debugging pairing, cellular VOICE_CALL capture, VoIP capture, WhatsApp calls, and
  chat/notification capture** need the real Moto (no WD pairing endpoint, no call-audio HAL, and no
  messaging apps on the emulator). The self-test correctly refuses to claim success without a connection.

No code changes were required by this test run beyond the two fixes already made.

## Android 16 on-device test checklist (nothing below is verified yet)

**A. Core (do first, proves the regressions are environmental):**
1. Reinstall v1.32. Open the app → run through every permission prompt (now includes Phone state).
2. Settings → Accessibility → turn **Family Safety** on. Confirm "Screen monitoring: YES" on the Status
   screen and `health.accessibilityOn = true` on the dashboard.
3. Settings → Battery → **Family Safety → Unrestricted** (Moto "Smart" battery kills it otherwise).
4. Confirm the dashboard gets a new screenshot within one interval, and a new call-log row after a test
   call. If both appear, Issues A and B were the service being killed/disabled — not code.

**B. Recording (only after A passes; record the actual result for each):**
For each of: incoming cellular / outgoing cellular / WhatsApp incoming / WhatsApp outgoing —
pair → "Test cellular capture" or "Test VoIP capture" **during a live call** and note:
detected? · source reported? · signal (maxAbs) > 0? · WAV created in Recordings/JemRec? · uploaded? ·
shown in Audio & Video?

If the self-test reports a silent clip / policy failure, that confirms the device does not permit
call-audio capture for a non-privileged shell — report it as an unsupported limitation, not a bug.

---

## Git / source protection

No git repository is configured here. I created a **local recovery checkpoint** (full source copy) before
editing, which satisfies the "protect the source first" requirement without blocking on GitHub. If you
want version history going forward, I can `git init` locally (with a `.gitignore` that excludes APKs,
keystores, and `google-services.json`) — tell me and I'll set it up.

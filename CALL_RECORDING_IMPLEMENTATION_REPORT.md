# Call Recording — Full Implementation Report (v1.28)

**Backup taken first:** `D:\Project\_backup\FamilySafety-2026-12-04-pre-chunk2` (132 files; build artifacts excluded). The previous working tree is preserved.

**Not fully functional until Moto-tested.** Call recording is implemented, isolated, and compiles clean; the parts that only a physical device can prove are marked device-gated below and are **not** claimed to work.

---

## 1. New and modified files

**New (all call-recording, in the isolated `com.example.familysafety.callrec` package):**
- `AdbConnManager.java` — ADB keypair/cert + connection (libadb-android).
- `CallRecState.kt` — writes recorder status to `devices/{id}.callRec`.
- `CallRecSetupActivity.kt` — consent + pairing UI + self-test + recording toggle + capture test.
- `PairingStore.kt` — persists paired/host/port + recording-enabled (own `fs_callrec` prefs).
- `CallRecorderService.kt` — the isolated foreground service: connect → push dex → watch calls → record.
- `CallDetector.kt` — cellular call start/stop (TelephonyCallback).
- `ShellRecorder.kt` — pushes/launches the shell recorder over ADB.
- `assets/callrec.dex` — the shell-run recorder (AudioRecord VOICE_CALL → WAV).

**Modified (minimal, explained):**
- `AndroidManifest.xml` — added `FOREGROUND_SERVICE_SPECIAL_USE` + `READ_PHONE_STATE`; put `CallRecSetupActivity` and the new `CallRecorderService` in `android:process=":callrec"`. *(No existing component changed.)*
- `build.gradle.kts` / `settings.gradle.kts` — dependency + version only (libadb/conscrypt added earlier; JitPack repo).
- `MainActivity.kt` — one line (the "Call recorder" button), from the earlier stage.

**Existing feature files: untouched this round** — MonitorService, MediaHarvester, CaptureAccessibilityService, ShotUploader, ScreenService, CallNotificationListenerService, TextLogger, MediaCloud, PinStore/PinActivity, AdminReceiver, Config. (The only prior-session edits to those were the additive security hooks + the MonitorService crash fix, already reviewed.)

## 2. Final architecture

```
  MAIN process (unchanged monitoring)        :callrec process (NEW, isolated)
  ├─ CaptureAccessibilityService             ├─ CallRecSetupActivity (consent + pairing + toggle)
  ├─ MonitorService (loc/calllog/media)      ├─ CallRecorderService (FGS specialUse, persistent notif + Stop)
  ├─ CallNotificationListenerService         │    ├─ AdbConnManager (connect to paired adbd)
  └─ PIN / security / device-admin           │    ├─ CallDetector (OFFHOOK→start / IDLE→stop)
                                             │    └─ ShellRecorder → app_process(shell) → callrec.dex
   A crash in :callrec CANNOT affect main    │         └─ AudioRecord(VOICE_CALL) → WAV
   (separate OS processes — verified).       ▼
                              /sdcard/Recordings/JemRec/*.wav
                                     │  (existing, UNCHANGED)
                              MediaHarvester → .jemrec_hidden → Cloudinary/Firestore → dashboard
```

**Design guarantees (as you required):**
- **Isolation:** everything recorder-related runs in `:callrec`. A failure there kills only that process; monitoring keeps running. *(Verified: two separate processes on the emulator.)*
- **Reuse, not duplicate:** recording only *writes a WAV*; the existing `MediaHarvester`/Cloudinary/Firestore pipeline uploads it — no second upload path, no Firebase/Cloudinary config change.
- **Native libs load on demand:** nothing loads until you tap Pair / the service connects.
- **Failure safety:** every step is try/caught; connection loss, restart, missing port, HAL refusal → a status, never a crash. `PairingStore` lets the service reconnect after a restart without re-pairing.
- **Transparent + consented:** off by default; a consent dialog gates recording; a persistent notification with a **Stop** action is shown whenever the recorder is active.

## 3. Build status & APK
- `:app:assembleDebug` → **BUILD SUCCESSFUL**.
- APK: `D:\Project\FamilySafety\FamilySafety-1.28-debug.apk` — **versionCode 29 / versionName 1.28**, package `com.example.familysafety`, debug-signed, ~24.9 MB.

## 4. Tested on the emulator (API 37 / Android "17", x86_64 — real, observed)
- ✅ Install, launch, **no crash** (crash buffer 0 across the whole session).
- ✅ **`:callrec` process isolation** — confirmed two separate processes (`…familysafety` + `…familysafety:callrec`).
- ✅ **Regression — screen-capture accessibility service** still connects (`accessibility capture connected` logged) with the new code present.
- ✅ Call-recorder setup screen renders; consent text present.
- ✅ (from the prior round, unchanged code) Firebase auth; **MediaHarvester** detect→relocate→upload→verify; pairing **error** handling.

## 5. Requires physical-device (Moto G Power, Android 16) testing — NOT verified
- ⚠️ **Genuine Wireless-debugging pairing** success (emulator has no real pairing endpoint).
- ⚠️ **Shell dex push + `app_process` run as the shell user** (needs a live paired connection).
- ⚠️ **`AudioRecord(VOICE_CALL)` actually capturing** — HAL-gated; the capture self-test on the Moto is the decider.
- ⚠️ **Both-side audio** — explicitly **not** claimed.
- ⚠️ **Call detection firing on a real cellular call** → auto start/stop.
- ⚠️ **End-to-end**: real call → WAV in Recordings/JemRec → relocate → Cloudinary/Firestore → dashboard playback.
- ⚠️ Connection recovery / reconnect-after-reboot on the device.

**How to test on the Moto:** install v1.28 → open **Call recorder** → steps 1–3 (pair + connect + shell self-test) → **Test capture now** while on a call (reports which source + whether non-silent) → if `VOICE_CALL` works, **Enable call recording**, make a call, confirm the clip appears under Audio & video.

## 6. Known Android 16 / device limitations
- **Both-side capture is HAL-gated** — no software can force it; the Moto's self-test is authoritative.
- **Wireless debugging must stay enabled** while recording is set up (visible in Developer options; never enabled silently).
- **VoIP calls** (WhatsApp/etc.) are **not** detected by TelephonyCallback — cellular only in this build.
- **specialUse FGS** and **`app_process`-as-shell** behavior on the specific Moto build are unverified.
- Recording other parties may require their consent by law in your region.

## 7. Bottom line
All technically feasible components are implemented, isolated in `:callrec`, and compile; existing features are intact (verified: accessibility still connects, 2-process isolation, zero crashes) and the recorder reuses the existing upload pipeline unchanged. **Whether it actually records a call is still the on-device question** — pair, run the capture self-test on the Moto, and that result decides it. I will not call it functional until that passes on your phone.

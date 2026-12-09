# v1.27 Emulator Test Report — Call-Recorder Chunk 1 + Full Regression

**Real testing on a running Android emulator. Nothing below is claimed as passed unless it was actually executed and observed.** Date 2026-12-04.

## Phase 1 — Environment (what's actually available)

| Capability | Status | Detail |
|---|---|---|
| Android SDK + build-tools | ✅ | build-tools 36.0.0; two SDKs on machine |
| ADB | ✅ | 1.0.41 / 37.0.3 |
| Android Emulator | ✅ | from the Android Studio SDK (`…/AppData/Local/Android/Sdk/emulator`) |
| Android 16 (API 36) image | ⚠️ closest | **No API 36 image; used API 37 (reports as Android "17") x86_64 Google Play.** This is *newer* than the Moto's Android 16, so its FGS/background/privacy restrictions are **at least as strict** — a good safety test, but **not identical** to the target. |
| Hardware acceleration | ✅ | **WHPX installed & usable** → emulator boots |
| Logcat / crash inspection | ✅ | main + `crash` buffer used |
| Firebase connectivity | ✅ | **auth genuinely succeeded** (id-token issued on-device) |
| Cloudinary connectivity | ⚠️ partial | upload pipeline ran; Cloudinary rejected the dummy non-audio test file → **Firestore chunk fallback used** (as designed). A real audio→Cloudinary round-trip was **not** tested. |
| Automated UI testing | ⚠️ partial | via `adb input` / `uiautomator`; no Espresso suite |

The AVD was booted headless (`-no-window -gpu swiftshader_indirect -wipe-data`); the app was installed and driven through adb + screenshots.

## Phase 2 — v1.27 implementation

| # | Test | Result | Evidence |
|---|---|---|---|
| 1 | APK install + launch | ✅ PASSED | `Success`; MainActivity Displayed; x86_64 native libs + debug signing OK |
| 2 | Login / authentication | ✅ PASSED | logcat `FirebaseAuth: Notifying auth state listeners about user ( cJRQ… )`; "Signed in: YES" on screen |
| 3 | Existing PIN / security | ⚠️ NOT TESTED | PIN gate only triggers on reaching a protected Settings screen; not exercised this session |
| 4 | Call-recorder setup screen | ✅ PASSED | screen renders fully (screenshot): disclosure text + 3 numbered steps |
| 5 | Wireless-debugging instructions | ✅ PASSED | "Open Wireless debugging settings" button + on-screen guidance present |
| 6 | Pairing port + 6-digit code input | ✅ PASSED | fields accept numeric input (verified on screen) |
| 7 | ADB self-pairing workflow | ⚠️ PARTIAL | the pairing pipeline **executed** (cert generated, conscrypt native lib loaded, TCP connect attempted). A **genuine successful pairing is NOT TESTED** — the emulator provides no real Wireless-debugging pairing endpoint I can drive, and I did not fake one. |
| 8 | Shell connection | ⚠️ NOT TESTED | depends on a successful pairing |
| 9 | Shell self-test (`id` + device info) | ⚠️ NOT TESTED | depends on a successful connection |
| 10 | Pairing failure / retry handling | ✅ PASSED | tapped Pair with a bogus port → clean on-screen error `Pairing failed: … ECONNREFUSED (Connection refused)`, **no crash, no hang** |
| 11 | App restart / pairing-state | ⚠️ PARTIAL | app restarts cleanly; pairing-state persistence not exercised (no successful pair to persist) |
| 12 | Dashboard call-recorder status | ⚠️ PARTIAL | the app **writes** `devices/{id}.callRec` (state set on screen open); dashboard **display** not verified from here |

## Phase 3 — Privacy & notification (what was observable)

- **Consent / disclosure screen:** ✅ present and clear — *"It does NOT record anything yet… You will turn on Developer options → Wireless debugging and pair, yourself… Debugging is never enabled silently; nothing is recorded in this step."*
- **Recording consent, persistent recording notification, Start/Stop controls, mic privacy indicator, "recording stops on request":** ⚠️ **NOT APPLICABLE / NOT TESTED** — **no recording is implemented in Chunk 1** (this build only pairs + self-tests). These belong to Chunk 2 and must be built + tested before any "recording" claim.

## Phase 4 — Audio recording capability

**⚠️ NOT TESTED / NOT SUPPORTED in this build.** No audio capture is implemented yet, and an emulator cannot prove the Moto's call-audio HAL. No both-side (or any) call recording is claimed.

## Phase 5 — Existing-feature regression (the priority)

| Feature | Result | Evidence |
|---|---|---|
| App launch / startup | ✅ PASSED | no crash on launch |
| Firebase auth | ✅ PASSED | id-token issued |
| Accessibility service (screen capture) | ✅ PASSED | enabled via settings → `dumpsys accessibility` shows it **Binding** (connected), no crash |
| MonitorService (location / health / background) | ✅ PASSED | runs as FGS; `types=0x00000008` (location) when permission granted |
| MediaHarvester | ✅ PASSED | see Phase 6 |
| Firestore metadata | ✅ PASSED | media upload state wrote `status:"verified"` with checksum |
| Cloudinary upload | ⚠️ PARTIAL | dummy non-audio rejected → **fallback to Firestore chunks worked**; real-audio Cloudinary path not tested |
| Notification monitoring / call logs / app logs | ⚠️ NOT TESTED | need real notifications/calls the emulator doesn't generate |
| Dashboard media playback | ⚠️ NOT TESTED | dashboard side, not reachable from here |
| No duplicate services / duplicate uploads | ✅ (observed) | dedup via stable fileId confirmed (single upload, verified); single MonitorService record |
| **Crashes / ANRs** | ⚠️ **1 BUG FOUND → FIXED** | see below |

### 🐛 Bug found and fixed (the main result of this testing)
- **Symptom:** "Family Safety keeps stopping" (crash-loop).
- **Root cause (real stack trace captured):** `MonitorService.startAsForeground` declared the **location** foreground-service type unconditionally; when the service starts **without location permission** (e.g. a boot / `START_STICKY` restart after the user revoked location), Android 14+ throws `SecurityException: Starting FGS with type location … requires FOREGROUND_SERVICE_LOCATION + ACCESS_FINE/COARSE_LOCATION`, and `START_STICKY` turns it into a crash-loop.
- **Pre-existing, not from the recorder work** — this code predates Chunk 1. In the normal setup flow location is granted *before* monitoring starts, so ordinary users don't hit it; the reachable path is **boot/restart with location revoked**.
- **Fix:** use the location FGS type **only when location permission is actually held**, otherwise start as a plain foreground service (service stays alive for health/call-logs/media; location updates were already permission-gated). Wrapped in try/catch as a final safety net. Behaviour is **identical** when location is granted.
- **Verified fixed:** with the fixed APK and location **not** granted, starting `MonitorService` → **app ALIVE, crash-buffer FATALs: 0** (the exact scenario that crash-looped before).

## Phase 6 — Media storage & upload (test with a real file)

Pushed a 20 KB `testcall.ogg` into `Recordings/JemRec`, granted All-files access, ran a scan:

| Step | Result |
|---|---|
| File detected | ✅ (`ensureHiddenDir` + scan ran on-device) |
| Hidden store created | ✅ `.jemrec_hidden/{CallRecordings,Audio}` + `.nomedia` created |
| Clip relocated out of public folder | ✅ `Recordings/JemRec` now empty; file in `.jemrec_hidden/CallRecordings/` |
| Dedup (no repeat upload) | ✅ stable `fileId`, single state entry |
| Upload | ✅ `uploadedChunks:1` (Cloudinary rejected dummy → Firestore chunk fallback) |
| Firestore metadata + status | ✅ `status:"verified"` + SHA-256 checksum |
| Original kept until server-verified | ✅ (delete-after-upload off; original retained) |
| Dashboard playback | ⚠️ NOT TESTED (dashboard side) |

**No second upload path was created — the existing `MediaHarvester`/`MediaCloud` pipeline was reused unchanged.**

## Phase 9 — APK build & delivery

- Clean Gradle build: ✅ `BUILD SUCCESSFUL`.
- Install + launch on emulator: ✅.
- Package: ✅ `com.example.familysafety`.
- Version: ✅ `versionCode 28`, `versionName 1.27`.
- Signing: ✅ debug-signed (installs over prior debug builds in place).
- File: `D:\Project\FamilySafety\FamilySafety-1.27-debug.apk` (25.0 MB — the +12 MB vs 1.26 is the multi-ABI ADB/crypto native libs; trimmable later with `abiFilters`).

## Remaining Motorola-specific unknowns (cannot be resolved without the physical device)
1. **Genuine Wireless-debugging self-pairing** success on the Moto (emulator gave no real pairing endpoint).
2. **Shell connection + self-test** (`id`/model) — depends on (1).
3. **VOICE_CALL both-side capability** — the whole purpose of Chunk 2's self-test; **HAL-gated, not provable on an emulator**. Both-side recording is **not** claimed.

## Summary
- **Successfully tested:** install, launch, Firebase auth, accessibility capture service, MonitorService FGS, **full MediaHarvester detect→relocate→upload→verify**, call-recorder setup UI + disclosure, pairing error handling; **found and fixed a real crash-loop bug** and verified the fix.
- **Not tested (honestly):** genuine ADB pairing success, shell self-test, any audio capture, notification/call-log capture, dashboard playback, PIN/lockout flow.
- **Net:** the existing monitoring features are intact (and now *more* robust — the FGS crash-loop is fixed), and Chunk 1's new code runs without crashing. The go/no-go for native call recording still rests on the on-device self-test, which only the Moto can answer.

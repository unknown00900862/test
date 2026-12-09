# VoIP Call Recording — Implementation Report (v1.29)

**Backup:** the pre-work tree is preserved at `D:\Project\_backup\FamilySafety-2026-12-04-pre-chunk2`.
**Not functional until Moto-tested.** VoIP (and cellular) *capture* is device-gated; nothing here is claimed to record on your phone until the on-device capture test passes.

## 1. Files created / modified (VoIP increment)

**New**
- `callrec/VoipDetector.kt` — detects a VoIP call via `AudioManager.MODE_IN_COMMUNICATION` (polled, 1.5 s end-confirm).
- `THIRD_PARTY_NOTICES.md` — Apache-2.0 attribution.

**Modified (minimal)**
- `assets/callrec.dex` (from `tools/recsrc/Recorder.java`) — added a `voip` mode: dynamic AudioPolicy capture of `USAGE_VOICE_COMMUNICATION` playback (other party) + MIC (user), mixed to WAV; plus a probe mode. Cellular path unchanged.
- `callrec/ShellRecorder.kt` — `start()`/`selfTestCapture()` take a `mode` ("cell"|"voip").
- `callrec/CallRecorderService.kt` — starts `VoipDetector` when VoIP is enabled; `onVoip()` starts/stops the shell recorder in voip mode.
- `callrec/PairingStore.kt` — `voipEnabled` opt-in flag.
- `callrec/CallRecSetupActivity.kt` — cellular vs VoIP enable/disable + per-mode capture tests + VoIP consent dialog.
- `build.gradle.kts` — version only (→ 1.29 / code 30).

**Existing feature files: untouched** (MonitorService, MediaHarvester, ShotUploader, ScreenService, CallNotificationListenerService, TextLogger, MediaCloud, PinStore/PinActivity, AdminReceiver, Config).

## 2. Components reused
The ADB self-pairing + shell connection (`AdbConnManager`), the isolated `:callrec` process + `CallRecorderService`, `PairingStore`, `CallRecState`, and — crucially — the **existing MediaHarvester → Cloudinary/Firestore → dashboard** pipeline (VoIP WAVs land in `Recordings/JemRec` exactly like cellular; **no second upload path, no Firebase/Cloudinary change**). Unique filenames (`voip_<epoch>.wav`), dedup via MediaHarvester's stable fileId, retry/verify unchanged.

## 3. JemRec code reused + license
- The VoIP capture sequence is ported from **JemRec `shellserver/.../shell/Voip.java`** (`Policy.register()`/`sink()`) and the **scrcpy `AudioPlaybackCapture.java`** pattern + `ActivityThread` system-context — **all Apache-2.0**. `AdbConnManager.java` is from **libadb-android** (Apache-2.0). Attribution is in `THIRD_PARTY_NOTICES.md` and in-source headers, per the license. Only the mechanism + small adapted snippets are reused.

## 4. Supported VoIP applications (by design)
Detection fires for any app that sets `MODE_IN_COMMUNICATION` on a call — **WhatsApp, Telegram, Viber, Signal, Google Meet, Instagram, Messenger**, etc. Capture copies players tagged `USAGE_VOICE_COMMUNICATION` that have **not** opted out. JemRec reports success (on *other* devices) for WhatsApp/Telegram/Viber/Signal/Meet. **Audio** of VoIP video calls is captured the same way (the **video** is not).

## 5. Unsupported / restricted
- Any app that sets **`ALLOW_CAPTURE_BY_NONE`** → **not recorded** (respected, not bypassed).
- **Video** of video calls → not captured (screen content, often FLAG_SECURE).
- **Instagram** specifically → unverified by JemRec; may work if it uses standard voice-communication usage.
- Exact **per-app attribution** → detection is mode-based (can't say which app with certainty; a played voice-message can briefly raise the mode).

## 6. Motorola Moto G Power / Android 16 compatibility
**Unverified — must be tested on the device.** The make-or-break is whether `AudioManager.registerAudioPolicyStatic` returns 0 (i.e. **the Moto's shell holds `CAPTURE_VOICE_COMMUNICATION_OUTPUT`**, Android-14+) and the HAL yields the loopback copy. The in-app **"Test VoIP capture"** reports exactly this (`VOIP_POLICY ok` + signal, or `VOIP_FAIL register=N`). JemRec proved this on Honor/Galaxy — **never a Moto**.

## 7. Build status
`:app:assembleDebug` → **BUILD SUCCESSFUL**. `FamilySafety-1.29-debug.apk`, versionCode 30 / versionName 1.29, `com.example.familysafety`, debug-signed, ~24.9 MB.

## 8. Emulator testing (API 37 / Android "17") — real, observed
- ✅ Install, launch, **0 crashes** (crash buffer).
- ✅ **`:callrec` process isolation** (two processes).
- ✅ New pairing screen renders **both** cellular + VoIP enable/disable + capture-test controls.
- ✅ **Regression**: accessibility (screen capture) still connects (`accessibility capture connected`).

## 9. Physical-device (Moto) testing
**NONE.** The emulator cannot pair (no real Wireless-debugging endpoint) or place real cellular/VoIP calls, so neither cellular nor VoIP *capture* was exercised. These require the Moto.

## 10. Existing-feature regression
No regression found: accessibility connects, 2-process isolation holds, 0 crashes, existing feature files untouched. (Most feature *flows* — location upload, notifications, call logs, contacts, etc. — still need a Moto pass; the emulator can't generate them.)

## 11. Remaining limitations
1. **Cellular + VoIP capture are device-gated and unverified on the Moto** — run the capture tests.
2. **Both-sides not guaranteed** (HAL).
3. VoIP detection is mode-based (no exact per-app attribution; brief false triggers possible from voice messages).
4. VoIP **video**: audio only.
5. **Wireless debugging must stay on** (visible in Developer options; never enabled silently).
6. Recording requires the manual pairing step; consent dialogs + persistent notification + Stop action are in place.
7. APK ~24.9 MB (multi-ABI native libs; trimmable with `abiFilters`).

## On-device test order (Moto)
1. Open **Call recorder** → steps 1–3 (pair + connect + **cellular** self-test).
2. **Test cellular capture** while on a cellular call → expect `VOICE_CALL` + signal.
3. **Test VoIP capture** *while on a WhatsApp call* → expect `VOIP_POLICY ok` + signal (the device gate).
4. If those pass, **Enable** the relevant recording; make a call; confirm the clip appears under Audio & video.
Paste the test output and I'll proceed from there.

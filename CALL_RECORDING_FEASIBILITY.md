# Call Audio Recording — JemRec-Style Feasibility Report

**Status: investigation only — no code changed. For review and approval before any implementation.**
Date: 2026-12-04 · Target device: Motorola Moto G (Power), Android 16, near-stock · App: Family Safety (`com.example.familysafety`)

---

## 0. TL;DR

- **The upload/storage/scan half is already built and working.** `MediaHarvester` scans `Recordings/JemRec` and the hidden `.jemrec_hidden/` store, moves finished clips out of the public folder, and uploads them (Cloudinary for the audio, Firestore for metadata). **No change is needed there.**
- **The recording half is feasible but not guaranteed**, and its success does **not** depend on our code — it depends on two things we cannot control or verify from here:
  1. JemRec's self-pairing over Wireless debugging actually completing on this phone, and
  2. the **Moto's audio HAL handing over the `VOICE_CALL` source** (many OEMs mute it). Only JemRec's on-device **Diagnostics → Self-test** can answer this.
- **Recommended path: keep JemRec as a SEPARATE installed app** (already how it's wired). **Do NOT re-embed JemRec into our APK** — that is exactly what broke v1.23 (screen capture + call logs died). That decision is revisited in §6.
- **One honest conflict with requirement #9 ("visibly indicated"):** shell-captured call audio may **not** trigger the OS microphone indicator, because the capture is done by the *shell* user, not by our app. "Visible indication" therefore has to be provided by us (consent screen + persistent notification), not relied upon from the OS. Details in §8.

---

## 1. Technical feasibility assessment

| Half of the feature | Feasible? | Notes |
|---|---|---|
| Store + upload recordings to our backend | ✅ **Done** | `MediaHarvester` already scans the folders, uploads to Cloudinary (audio) + Firestore (metadata), with dedup, retry, verify, optional delete-after-upload. |
| Detect recordings in a dedicated local folder | ✅ **Done** | Scans `Recordings/JemRec` **and** `.jemrec_hidden/{CallRecordings,Audio}` (relocated out of the public tree, `.nomedia` applied). |
| Record **both sides** of a normal cellular call | ⚠️ **HAL-gated / unverified** | Only possible via the shell `VOICE_CALL` source. Works *iff* the Moto HAL exposes it. Unknown until the self-test. |
| Record both sides of **messenger** calls (WhatsApp/Telegram/Meet) | ⚠️ **Possible on Android 14+** | JemRec supports these app-by-app on 14+; still HAL/app dependent. |
| Do all this **without root and without Device Owner** | ✅ **Yes** | JemRec uses Wireless-debugging **self-pairing** to obtain shell (uid 2000) privileges on-device. No PC, no root, no Device-Owner enrollment. |
| Embed the recorder **inside our APK** | ❌ **Rejected** | Attempted in v1.23; it broke core monitoring on the real phone. See §6. |

**Bottom line:** it is a *configuration + device-capability* problem, not a coding problem. Our side is ready; the unknown is the Moto HAL.

---

## 2. JemRec implementation details relevant to compatibility

JemRec (`com.jemcik.jemrec`, Apache-2.0, F-Droid) — mechanism, confirmed from both its source (analysed 2026-12-03) and its F-Droid description:

1. **Bundles an ADB client** inside the app.
2. **Self-pairs over the loopback address** (`127.0.0.1`) against the phone's **own Wireless debugging**. The user types the 6-digit Wireless-debugging pairing code into a JemRec notification. Both ADB ends live on the same handset — no PC.
3. Through that shell session it **launches a small shell-privileged daemon** (a scrcpy-derived capture process running as uid 2000 / `shell`), then closes the ADB session.
4. The daemon **watches call state** and, for each call, reads the **`VOICE_CALL` audio source** — which carries *both* uplink and downlink — using `android.permission.CAPTURE_AUDIO_OUTPUT`. That permission is `signature|privileged`; an ordinary app can never hold it, **but the shell user can**. The app itself is never in the audio path.
5. Output: **Ogg/Opus** files written to **`Recordings/JemRec`** (via MediaStore).
6. **Messenger calls** (WhatsApp, Telegram, Signal, Viber, Google Meet) can be captured app-by-app on **Android 14+**.

**Compatibility-relevant side effects (important):**
- While JemRec is installed, **USB debugging and Wireless debugging stay ON**; JemRec **re-enables them** if they're switched off. To turn debugging off for good you must **uninstall JemRec first**.
- Pairing/port can change when Wireless debugging restarts (e.g. after some reboots / Wi-Fi changes) → the shell session may need to be **re-established**. JemRec handles re-pair, but it is the single most fragile part.

**Alternative found during research:** `com.kitsumed.shizucallrecorder` — a **Shizuku**-based call recorder (same shell-privilege idea via Shizuku instead of self-pairing). Mentioned for completeness; Shizuku itself must be started via ADB/Wireless-debugging each boot, so it trades one fragility for another. Our sibling project `FamilyControl` already explored the Shizuku route.

---

## 3. Required Android permissions and APIs

**If we keep JemRec separate (recommended): Family Safety needs NO new permissions.**
- Recording perms (`CAPTURE_AUDIO_OUTPUT`, shell access) live entirely in JemRec / its shell daemon.
- Our app only needs what it already has: `INTERNET`, and **All-files access** (`MANAGE_EXTERNAL_STORAGE`) so `MediaHarvester` can read `Recordings/JemRec` and the hidden folder. Both already granted in the current setup.

**APIs already in use on our side:** `File.walkTopDown` scan, SHA-256 dedup, Cloudinary multipart upload (`MediaCloud`), Firestore metadata (`media/{id}`), `Source.SERVER` confirm-before-delete.

**If we were to embed (NOT recommended — see §6):** we'd need the whole JemRec machinery — bundled ADB client (`libadb-android` + BouncyCastle/Conscrypt for pairing crypto), the scrcpy-derived dex daemon shipped as an asset, a pairing UI, `WRITE_SECURE_SETTINGS`-style flows via shell, plus the services/receivers that broke v1.23.

---

## 4. Motorola Moto G Power / Android 16 compatibility assessment

- **OS version:** JemRec requires **Android 12+**; Android 16 is covered. Messenger-call capture needs **14+** (we're fine).
- **The decisive unknown — the HAL:** JemRec's F-Droid page states plainly that it needs *"a phone whose audio hardware hands over the voice-call source."* Many OEMs (and specifically a lot of recent Motorola/Qualcomm stacks) **mute or deny** `VOICE_CALL`/`VOICE_DOWNLINK` even to the shell user. **We cannot know whether this Moto does until JemRec's Diagnostics → Self-test is run on it.** This is the make-or-break check.
- **Historical corroboration:** our own earlier ambient-mic recorder (`CallAudioRecorder`, removed in v1.9) failed on this exact phone because Android 16 (a) bans starting the mic from the background and (b) the OS mutes third-party mic during calls. JemRec's shell path is designed to get *around* the third-party-mic limitation, but it still can't beat a HAL that refuses the source.
- **Battery/kill behaviour:** the Moto's aggressive background management (the recurring cause of our monitoring gaps) can also kill JemRec's daemon; "Unrestricted" battery for JemRec is required for reliability.
- **Wireless-debugging persistence:** acceptable on a dedicated child device, but it means Developer Options stays visibly enabled — a savvy child may notice (and it's a disclosure item, §8).

**Verdict:** Android-version compatible; **device-capability is unproven and genuinely uncertain on this Moto.** Do not promise both-sides audio until the self-test passes.

---

## 5. Limitations for each audio source

| Audio source (requirement #4) | Accessible? | How / why not |
|---|---|---|
| **Surrounding microphone (ambient)** | ⚠️ Only when app is visible / mic-FGS | Normal `RECORD_AUDIO` + a microphone foreground service. **Android 16 blocks background mic start**, and the OS **mutes 3rd-party mic during a call**. Not a call solution. |
| **Device owner's own voice (their speech)** | ⚠️ Partial | During a call = the **uplink**; only via the shell `VOICE_CALL`/`VOICE_UPLINK` source. Outside a call, ambient mic (subject to the row above). |
| **Audio played through the speaker (the other party / media)** | ❌ for normal apps · ⚠️ via shell | The call **downlink** is **not** capturable by an ordinary app; `MediaProjection` audio capture **explicitly excludes call/voice audio**. Only the shell `VOICE_DOWNLINK`/`VOICE_CALL` source reaches it — HAL permitting. |
| **Both sides of a supported call** | ⚠️ HAL-gated | The `VOICE_CALL` source carries both; needs `CAPTURE_AUDIO_OUTPUT` (shell only) **and** a HAL that hands it over. This is JemRec's whole purpose — and the one thing the self-test must confirm on this Moto. |

---

## 6. Proposed integration architecture

**Recommended: "two cooperating apps," which is essentially what's already wired.**

```
┌─────────────────────┐        writes Ogg/Opus         ┌──────────────────────────┐
│ JemRec (separate)   │  ───────────────────────────▶  │ /sdcard/Recordings/JemRec │
│  • self-pairs ADB   │                                └──────────────┬───────────┘
│  • shell daemon     │                                               │ MediaHarvester
│  • VOICE_CALL source│                                               │ relocates (finished clips)
└─────────────────────┘                                               ▼
                                                      ┌──────────────────────────────┐
                                                      │ /sdcard/.jemrec_hidden/        │
                                                      │   CallRecordings/  (+ .nomedia)│
                                                      └──────────────┬─────────────────┘
                                                                     │ scan + upload
                                              ┌──────────────────────┼───────────────────────┐
                                              ▼                                               ▼
                                   Cloudinary (audio file)                      Firestore devices/{id}/media
                                                                                 (metadata, status, link)
                                                                                 → dashboard "Audio & video"
```

- **Family Safety stays the clean, light app** (current v1.26 lineage). JemRec does the privileged recording in its own process/sandbox, so it **cannot take down our monitoring** — the key lesson from v1.23.
- **Backend preserved exactly** as required (#8): Cloudinary for the audio bytes, Firestore for metadata/session/linkage. `MediaHarvester.uploadOne` already does Cloudinary-first with a Firestore-chunk fallback.
- **Disclosure/consent** handled on our side (§8): a one-time in-app consent screen + a persistent "call recording active" notification, plus a dashboard on/off that the phone honours.

**Explicitly rejected: embedding JemRec into our APK.** We tried it (the `FamilySafety-CallRec` fork → v1.23). It added an InCallService, a second notification-listener, a boot receiver and ~8 permissions, ballooned the app to 30 MB, and the Moto killed/restricted the heavier process — screen capture and call logs stopped. We reverted to the clean app (v1.24+). Re-embedding would re-introduce that risk for no capability gain, since the separate app records to the same folder.

**Optional later enhancement (small, our side only):** surface JemRec's state in our dashboard — "recorder paired / recording / not set up" — by reading a status the setup flow writes. (The old embed wrote `callRecorderPaired`/`callRecorderOn` to health; a separate-app version would need JemRec or a tiny helper to report it. Low priority.)

---

## 7. Files / classes that *would* need modification (if approved)

**For the recommended separate-app path, almost nothing changes — that's the point.** The realistic (small) work items:

| File / area | Change | Why |
|---|---|---|
| `MediaHarvester.kt` | **None required** (already scans both folders) | Confirm `Call recording` label + opus/ogg in `AUDIO_EXT` (both present). |
| Dashboard `settings.js` / `overview.js` | *(optional)* add a "Call recorder status" row | Only if we want paired/recording visibility without the embed. Needs a status source. |
| `README` / setup notes | add JemRec install + self-test + battery steps | User guidance, not code. |
| **No manifest change, no new permissions, no new services** | — | Keeps the app clean and un-killable. |

**If embedding were chosen instead (not recommended):** `app/build.gradle.kts` (ADB/crypto/media3 deps), `AndroidManifest.xml` (services/receivers/perms), ~140 ported JemRec `.kt` files, a `CallRecorderBridge`, a pairing screen, and `MainActivity` wiring — i.e. rebuild the v1.23 fork. Listed only for completeness.

---

## 8. Testing steps and security considerations

### Testing (on the Moto, in order)
1. Install **JemRec** (F-Droid `com.jemcik.jemrec`).
2. Enable **Developer options → Wireless debugging**; complete JemRec's pairing (type the 6-digit code into its notification).
3. **Run JemRec → Diagnostics → Self-test.** *This is the decisive step* — it reports whether this Moto hands over both sides. **If it fails here, both-sides recording is not possible on this device by any un-rooted method**, and we stop.
4. Make a **real test call** (speakerphone first, then normal earpiece). Check the clip in `Recordings/JemRec`, then confirm it appears under **Audio & video** in the dashboard (our side already handles this).
5. Repeat for a **WhatsApp** call (Android-14+ path).
6. Turn on **delete-after-upload** (our dashboard toggle) and confirm the clip uploads then clears, with server-confirmation before deletion.
7. Reboot the phone; confirm JemRec re-pairs and recording resumes (the fragile case).

### Security & privacy considerations
- **Consent & law:** two-party-consent jurisdictions require the other party's consent; call recording of a child's calls has legal limits that vary by region. This must be a deliberate, disclosed choice by the account owner.
- **Visible indication (requirement #9) — honest caveat:** because the capture is performed by the **shell** user, the normal **on-screen microphone indicator may not appear** for call audio. To satisfy "disclosed, authorized, visibly indicated" we must provide the visibility ourselves: a **one-time consent screen**, a **persistent notification** while recording is enabled, and the dashboard on/off switch. We should **not** claim the OS indicator covers it.
- **Debugging stays on:** Wireless/USB debugging remains enabled (JemRec re-enables it). This is a mild attack-surface increase and is **visible in Developer Options** — disclose it; do not try to hide it. (Our new Security Monitoring already logs accessibility/permission tampering; it does **not** and should not silently toggle debugging.)
- **No hidden recording / no bypass (requirement #9):** we will not auto-enable Wireless debugging for the user, will not suppress indicators, and will not record without the owner enabling it. The self-pairing step is intentionally a manual, user-performed action.
- **Data handling:** recordings are sensitive. They go to Cloudinary (audio) + Firestore (metadata) under the existing authenticated account; the hidden folder is a *convenience* (keeps clips out of the gallery) **not security** — a file manager with hidden files shown, or USB, can still reach them.

---

## Recommendation

**Approve the separate-app architecture (JemRec installed alongside Family Safety).** It needs essentially no code change on our side, preserves the backend, and cannot endanger core monitoring. **Gate everything on the on-device JemRec self-test** — if the Moto's HAL doesn't hand over the voice-call source, no un-rooted approach (embedded or separate) can record both sides, and we should set that expectation up front rather than ship something that records one side or silence.

*Awaiting review/approval before any implementation.*

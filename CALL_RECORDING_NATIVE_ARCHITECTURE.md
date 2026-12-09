# Native Call-Recording Integration — Architecture & Plan (Phases 1–2)

**Status: design only. NO code changed. Implementation (Phase 3) will not start until you approve this.**
Companion to [`CALL_RECORDING_FEASIBILITY.md`](CALL_RECORDING_FEASIBILITY.md). Date 2026-12-04 · Device: Moto G Power, Android 16 · App: `com.example.familysafety`

---

## 0. What you asked vs. what I'm recommending (read first)

You want the recorder **built into Family Safety** (native), not a separate JemRec app. That's the plan below. But two things must be stated up front so you approve with full information:

1. **"Native" does not remove the two hard limits.** Recording **both sides** of a call *requires* a **shell-privileged component** (the `CAPTURE_AUDIO_OUTPUT` permission is `signature|privileged` — no in-process app code can ever hold it). So a "native" build still ships an **authorized shell daemon** paired via Wireless debugging. And it is still **gated by the Moto's audio HAL** — if the HAL won't hand over the voice-call source, nothing (native or separate, embedded or not) can record both sides. This is unknowable until an on-device self-test.
2. **Why v1.23 broke, and how this design avoids it.** v1.23 failed **not** because of shell recording — it failed because the embed ran **in the main app process** and bolted on an **InCallService** (telecom binding), a **second notification-listener**, a boot receiver and ~8 permissions, making the whole 30 MB process heavy enough for the Moto to kill/restrict → screen capture + call logs died. **This design fixes that structurally:** the recorder runs in an **isolated `:callrec` process** with a **minimal** component/permission set and **none** of those telecom/notification-listener pieces. If the recorder misbehaves, the main monitoring process is insulated and keeps running.

So: yes, native — but *isolated and minimal*, and honest about the HAL.

---

## Phase 1 — Inspection of the existing system (done)

**Current recording posture:** the app has **no audio permissions and no recorder code** today. Call recording currently depends on an external recorder writing to `Recordings/JemRec`, which our uploader ingests.

**`MediaHarvester.kt` (the ingest/upload engine — reuse as-is):**
- Background `Thread` scan (throttled from `MonitorService`); gated on All-files access + signed-in.
- Scans `Recordings/JemRec` **and** `.jemrec_hidden/{CallRecordings,Audio}`; `relocateIntoHidden()` moves finished clips out of the public tree; `.nomedia` applied.
- Per-file stable `fileId` = SHA-256(folderId|relPath|name|size|mtime) → **dedup + deterministic doc id**; **stability check** (unchanged ≥30 s, age ≥10 s) so a still-recording file is never uploaded.
- **Cloudinary-first** via `MediaCloud.upload(ctx, stream, size, name) → Pair<cldId, cldUrl>` (unsigned preset, `video/upload` endpoint, `MAX_BYTES = 40 MB`), **falling back** to the Firestore base64-chunk pipeline on any failure. Opus/Ogg are in `AUDIO_EXT` → `audio/ogg`.
- **Metadata doc** `devices/{id}/media/{fileId}`: `app, kind, fileName, ext, mime, sizeBytes, time, cldId, cldUrl, resourceType, storage, uploadStatus (uploading|uploaded|failed|retry|waiting_network|skipped_oversize), verificationStatus, cleanupStatus, uploadProgress, chunks`.
- **Verify + retry + authorized delete** (`Source.SERVER` confirm before deleting the only original).

**Dashboard (`dashboard-live/.../sections/media.js`):** reads `devices/{id}/media`, plays Cloudinary (`cldMediaLow`→`cldMediaOrig`) or stitches Firestore chunks (`blobFor`); `effStatus()` derives upload state. Already renders audio clips under **Audio & video**.

**Licensing:** JemRec (`com.jemcik.jemrec`) and its scrcpy-derived daemon are **Apache-2.0**. Any code we reuse/port obliges us to ship their `LICENSE` + `NOTICE` and attribute. A clean-room re-implementation still should credit the approach. (We will keep a `third_party/` note either way.)

**Conclusion of Phase 1:** the **entire storage/upload/dashboard half is ready and must not be duplicated or changed** (requirement #4). New work is confined to *producing the file* and *reporting recorder state*.

---

## Phase 2 — Required APIs, pairing workflow, permissions, limitations

### 2.1 The privilege problem (why a shell component is unavoidable)
- Both-sides call audio = the **`VOICE_CALL`** audio source (also `VOICE_UPLINK`/`VOICE_DOWNLINK`). Reading it needs **`android.permission.CAPTURE_AUDIO_OUTPUT`** = `signature|privileged`. **An installed app cannot hold it.** The **`shell` user (uid 2000) can.**
- Therefore the recorder has two parts:
  - **In-app (unprivileged):** pairing/consent UI, lifecycle, notification, status, hand-off of finished files to `MediaHarvester`.
  - **Shell daemon (privileged):** a small process launched *as shell* that opens `AudioRecord(VOICE_CALL)`, encodes Opus/Ogg, writes to our folder. Shipped as a **dex asset**, run via `app_process`/`dalvikvm` over the paired ADB shell.

### 2.2 Authorized Wireless-debugging pairing workflow (no PC, no root, no Device Owner)
1. User opens **Set up call recorder** in the app → **consent screen** (what's recorded, that debugging stays on, legal note) → explicit **Enable**.
2. App opens **Developer options → Wireless debugging**; user taps **Pair device with pairing code**.
3. App shows a **notification/field**; user types the **6-digit code**. App's embedded **ADB client self-pairs to `127.0.0.1`** (loopback), obtaining a shell session **on the same phone**.
4. App uses the session to **launch the shell daemon**, then closes the session. Daemon persists as shell.
5. **Visible controls:** Start/Stop in the app + the dashboard; a **persistent "Call recording active" notification** whenever enabled.
6. **Re-pairing:** Wireless-debugging port can change after reboot/Wi-Fi change → the app detects a dead session and **re-prompts** (we never silently re-enable debugging).

### 2.3 Permissions (deliberately minimal — requirement #6 "no unnecessary permissions")
- **In-app:** `INTERNET`, `ACCESS_NETWORK_STATE` (already present), `MANAGE_EXTERNAL_STORAGE` (already granted), `POST_NOTIFICATIONS` (already present), `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_SPECIAL_USE` (for the recorder service's own FGS). Possibly `READ_PHONE_STATE` **only if** we do in-app call-state detection; **preferred:** let the shell daemon watch call state so we **avoid** adding phone permissions.
- **NOT added (unlike v1.23):** ❌ no `BIND_INCALL_SERVICE`/InCallService, ❌ no second `NotificationListenerService`, ❌ no `MANAGE_ONGOING_CALLS`, ❌ no extra boot/USB receivers. `CAPTURE_AUDIO_OUTPUT` is **never** declared by the app (it's the shell's).
- **Deps:** `libadb-android` (ADB client) + BouncyCastle (`bcprov`/`bcpkix`) + Conscrypt for the pairing TLS/crypto. These add size but **bind nothing in the telecom/UI stack**.

### 2.4 Audio-capability matrix — *to be verified, not assumed* (requirement #3)
| Capability | Mechanism | Expectation on this Moto/A16 |
|---|---|---|
| **Ambient microphone** | In-app `AudioRecord(MIC)` + mic FGS | Works **only while app visible / mic-FGS**; **background start banned**; **muted during calls**. Not a call solution. |
| **Owner's voice during a call** | Shell `VOICE_UPLINK`/`VOICE_CALL` | HAL-gated. |
| **Incoming/other-party (downlink)** | Shell `VOICE_DOWNLINK`/`VOICE_CALL` | HAL-gated; **impossible for a normal app** (MediaProjection excludes call audio). |
| **Both sides** | Shell `VOICE_CALL` | **HAL-gated — the make-or-break.** Verify with the self-test before claiming support. |
| **Messenger calls (WA/TG/Meet)** | Shell capture, app-by-app | Android 14+ path; app- and HAL-dependent. |

**Self-test (built as part of Phase 3):** trigger a short shell `VOICE_CALL` capture during a test call and measure signal on each leg; report `both | uplink_only | downlink_only | silent | unsupported`. **We claim only what the self-test proves.**

---

## 3. Proposed architecture (native, isolated, modular)

```
          FAMILY SAFETY APK  (com.example.familysafety)
┌───────────────────────────────┬───────────────────────────────────────────┐
│  MAIN process (unchanged)      │  :callrec process  (NEW — isolated)         │
│  • CaptureAccessibilityService │  • CallRecorderService (FGS specialUse,     │
│  • MonitorService (calllogs,   │      persistent "Recording active" notif,   │
│    location, MediaHarvester)   │      Start/Stop)                            │
│  • CallNotificationListener    │  • AdbPairingClient (self-pair 127.0.0.1)   │
│  • Security/PIN, etc.          │  • ShellSession (launch/supervise daemon)   │
│                                │  • SelfTest, CallRecState (Firestore状态)   │
│  (killing :callrec does NOT    │  • asset: recorder-daemon.dex (shell-run,   │
│   affect this process)         │      AudioRecord(VOICE_CALL)→Opus/Ogg)      │
└───────────────────────────────┴───────────────┬─────────────────────────────┘
                                                 │ writes Opus/Ogg
                                                 ▼
                             Recordings/JemRec  →  relocate  →  .jemrec_hidden/CallRecordings
                                                 │ (EXISTING MediaHarvester — unchanged)
                                   Cloudinary (audio)  +  Firestore devices/{id}/media
                                                 ▼
                                      Dashboard → Audio & video (plays) + Call-recorder status card
```

**Design rules that make it safe/maintainable (requirement #6):**
- **`android:process=":callrec"`** on every recorder component → crash/kill isolation from monitoring. *This is the single most important fix vs v1.23.*
- **Reuse, don't duplicate:** the recorder only **writes files + a status doc**; `MediaHarvester` does all upload/dedup/retry/verify/delete. No second upload path (requirement #4).
- **Minimal surface:** one FGS + one setup Activity + the pairing client. No telecom/notification-listener components.
- **Fail safe:** every failure (pairing expired, daemon dead, no network, HAL refuses) → a **state**, never a crash; monitoring untouched.

### 3.1 Dashboard recorder states (requirement #5) → data model
A single `devices/{id}.callRec = { state, detail, updatedAt, lastError }` drives the dashboard card; file upload states come from the existing `media` doc.

| State | Source |
|---|---|
| `not_configured` | never set up |
| `authorization_required` | pairing missing/expired → needs the user to re-pair |
| `connected` | paired, daemon alive, idle |
| `recording` | a call capture in progress |
| `uploading` / `upload_completed` | from the `media` doc (`uploadStatus`) for that clip |
| `unavailable` | self-test says HAL won't hand over the source |
| `error` | `lastError` populated |

Dashboard work: a **"Call recorder" card** in `overview.js`/`settings.js` reading `callRec` + Start/Stop (writes a command the `:callrec` service honours); recordings already appear in **Audio & video**.

---

## 4. Files/classes to create or modify (if approved)

**New (all in `com.example.familysafety.callrec`, `:callrec` process):**
- `CallRecorderService.kt` — FGS, persistent notification, start/stop, supervises the daemon.
- `AdbPairingClient.kt` — loopback self-pairing (libadb-android + BC/Conscrypt).
- `ShellSession.kt` — launch/monitor the daemon over the shell session; detect death → `authorization_required`.
- `SelfTest.kt` — capability probe; writes `both|uplink_only|…`.
- `CallRecState.kt` — writes `devices/{id}.callRec`.
- `CallRecSetupActivity.kt` — consent + pairing UI + Start/Stop controls.
- `assets/recorder-daemon.dex` — the shell-run recorder (clean build; Apache-2.0 attribution if derived from JemRec/scrcpy).
- `third_party/NOTICE`, `LICENSE-*` as licensing requires.

**Modified (small, additive):**
- `AndroidManifest.xml` — the `:callrec` service (+ FGS type) and setup Activity; minimal perms above. **No** InCallService/notification-listener/boot additions.
- `app/build.gradle.kts` — libadb-android, bcprov/bcpkix, conscrypt.
- `MainActivity.kt` — a "Set up call recorder" entry → `CallRecSetupActivity`.
- Dashboard: `overview.js`/`settings.js` recorder card; `actions.js` Start/Stop command.
- **`MediaHarvester.kt` — NO change** (already ingests the folders).

---

## 5. Phased plan, testing, security

**Phase 3 (after approval):** build the `:callrec` module + daemon + setup/consent UI + dashboard card. Keep monitoring code untouched; verify the main app still builds/behaves first.
**Phase 4 (device):** install on the Moto → consent → Wireless-debugging pair → **run the self-test** (the gate). 
**Phase 5 (verify):** real cellular call (speaker, then earpiece) + a WhatsApp call → clip in folder → Cloudinary upload → `media` metadata → **dashboard playback**; test reboot/re-pair, network loss, delete-after-upload.

**Testing checklist:** pairing success/expiry/re-pair; daemon death recovery; self-test verdict accuracy; both-sides vs one-side vs silent; upload + verify + authorized delete; **monitoring regression check** (screenshots + call logs + location still flowing with `:callrec` running *and* after it's killed).

**Security/privacy (requirements #2, #6):**
- Explicit owner consent screen; **persistent recording notification**; visible Start/Stop; dashboard on/off honoured by the phone.
- **Never** auto-enable Wireless debugging or hide it; pairing is a manual user action; debugging stays visibly on in Developer options (disclose it).
- **Honest indicator caveat:** shell-captured call audio may **not** trigger the OS mic indicator (capture is by the shell user) → we provide visibility via the consent screen + persistent notification, and must **not** claim the OS dot covers it.
- Recordings are sensitive → existing authenticated Cloudinary/Firestore path; the hidden folder is convenience, **not** security.
- Legal: call-recording consent laws vary; two-party-consent regions need the other party's consent. Owner's deliberate choice.

---

## Effort & risk (so you can decide)
- **Effort:** substantial — the ADB self-pairing client + shell daemon + self-test is the bulk (essentially re-implementing JemRec's core, cleanly and isolated). The upload/dashboard side is nearly free (reused).
- **Risk, honestly:** the isolated `:callrec` process removes the v1.23 "takes down monitoring" risk. The **irreducible** risk is the **HAL gate** — if the Moto's self-test comes back `silent`/`unsupported`, this effort yields no both-sides audio, and that cannot be fixed in software.
- **My recommendation:** if you want to proceed native, approve **Phase 3 for the pairing + self-test path FIRST (a thin vertical slice)**, run it on the Moto, and only build out full capture if the self-test passes. That spends the least effort before the make-or-break answer.

**Awaiting your approval before any implementation. Tell me: proceed with the full native build, or the thin "pair + self-test first" slice?**

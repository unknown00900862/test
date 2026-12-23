# FamilySafety — Firebase Security Architecture Upgrade

**Status:** Design only (Phases 1–4). **No code is changed and nothing is deployed in this document.**
Implementation (Phase 5) and staging (Phase 6) proceed **only after explicit approval**.
**Date:** 2026-12-09 · **Firebase project:** `family-safety-82898`

> Guiding constraint: do not rewrite the app. Keep the existing capture → Firestore/Cloudinary
> upload paths working unchanged. Change only *how identity is obtained and authorized*, and
> add the Firestore rules layer that is currently absent.

---

## Phase 1 — Security design & findings

### 1.1 Current trust model (as built)

```
          one shared email/password  (compiled into every APK, Config.kt)
                      │
        ┌─────────────┼───────────────────────────┐
        │             │                            │
   Child device   Child device   ...          Parent dashboard
   (app)          (app)                        (types same email/password)
        │             │                            │
        └─────────────┴───────────┬────────────────┘
                                   ▼
                     Firebase Auth user  = ONE identity
                                   ▼
            Firestore  devices/{randomUUID}/…   (deviceId = SharedPrefs UUID, NOT the auth uid)
            Cloudinary unsigned preset "familysafety"
```

Everyone — every child device and the parent — authenticates as the **same** Firebase user.
Data is partitioned only by a **random UUID document path**, not by identity.

### 1.2 Findings (mapped to your objectives)

| # | Finding | Severity | Objective |
|---|---------|----------|-----------|
| F1 | **Shared email/password compiled into the APK** (`Config.kt:12,15`, used at `MainActivity:289`, `MonitorService:239`, `CallNotificationListenerService:388`, `SecurityLog:55`). Extractable from any APK → full read/write to **every** child's data. | Critical | 1 |
| F2 | **No per-device identity.** `deviceId` is a random SharedPrefs UUID (`Config.kt:26`); it is a document key, not an auth principal. Any holder of the shared account can read/write any `devices/{uuid}`. | Critical | 2 |
| F3 | **No Firestore Security Rules in the project.** `firebase.json` declares only `storage.rules`; there is no `firestore.rules`. Firestore rules live only in the console and — given the app works — are effectively `allow if request.auth != null` (same shape as `storage.rules`). **Any authenticated client can read/write the entire database.** | Critical | 3 |
| F4 | **Parent dashboard shares the device identity** (`dashboard-live/public/js/app.js:60` signs in with the same email/password). No admin/device separation; a leaked device credential is also the admin credential. | High | 4 |
| F5 | **Cloudinary unsigned upload preset** (`familysafety`, cloud `isytujm2`, in `ShotUploader.kt` + `MediaCloud.kt`). Anyone who reads the APK learns cloud+preset and can upload arbitrary media to your account (quota/abuse, and reads of public `cldUrl`s). Preset format/size/folder/type limits unknown and must be audited in-console. | Medium | 5 |
| F6 | **Admin credentials reachable from the mobile code path.** `maintenance/fs_maintenance.py:33,89-91` reads `Config.kt` to recover `LOGIN_EMAIL/PASSWORD`; `API_KEY` is hardcoded at line 35; the Cloudinary **secret** is in `maintenance/config.json`. The admin credential == the device credential today. | High | 6 |
| F7 | **Clients can write their own settings/commands.** Because one identity has full write, a device could alter `devices/{id}` admin fields (`captureIntervalMs`, zones) or `commands`, and could flip any "authorized" flag if one existed. | High | 3 |

### 1.3 Compatibility facts that constrain the fix

- **Historical data is keyed by random UUID**, and those UUIDs are referenced everywhere: Cloudinary `cldFolder` strings, `cldTrash` queues, dashboard `localStorage` caches (`lochist_<dev>`), both dashboards' `devices/{dev}/...` reads, and `maintenance/state.json`. **Renaming device document paths to the auth UID would break all of these.** → The migration must **keep existing `devices/{deviceId}` paths** and bind identity to them, not move them.
- **Free (Spark) tier.** Blaze was previously rejected (India prepaid friction). Anything requiring Cloud Functions / Admin SDK token minting (custom claims, server-signed enrollment) needs Blaze. The recommended design therefore has a **free-tier path** that needs no server, plus a **custom-token upgrade** documented for when/if Blaze is acceptable.
- **Do not touch capture/collection.** Screenshot, notification, call, location, and media collection code stays byte-for-byte the same except for the **sign-in call** it depends on. Transparency controls (the permanent capture notification, the on-device toggles) are preserved.

---

## Phase 2 — Proposed Firebase authentication architecture

### 2.1 Anonymous Auth vs Custom-Token — evaluation

| Criterion | Anonymous Auth (+ enrollment registry) | Custom Token (claims) |
|-----------|----------------------------------------|-----------------------|
| Removes shared password from APK | ✅ yes | ✅ yes |
| Server required | ❌ none (free tier OK) | ✅ Cloud Function + **Blaze** |
| Per-device identity | ✅ stable per-install UID | ✅ uid + claims |
| Independently revocable | ✅ via admin-owned registry flag / Firebase console "disable user" | ✅ revoke token / claim |
| "Not automatically trusted" | ✅ **enforced** — a fresh anon uid is *unauthorized* until the parent approves it (rules require a registry doc the device cannot write) | ✅ claim only set after server check |
| Prevent client self-authorizing | ✅ authorization lives in an **admin-write-only** doc | ✅ claims are server-only |
| Admin/device separation | ✅ admin = the parent's own account; devices = anon uids | ✅ role claim |
| Complexity | Low–medium (rules + a small enrollment screen) | High (server, deploy, billing) |

**Recommendation: Anonymous Auth + an explicit, admin-approved enrollment registry**, with **custom
tokens documented as a later hardening step**. This meets every stated requirement on the free tier.
Crucially, it honors *"do not assume anonymous users are automatically trusted"*: an anonymous
sign-in only yields a uid; **authorization is a separate, parent-controlled step** enforced by rules.

### 2.2 Identity model

- **Device identity** = Firebase **Anonymous** user (`signInAnonymously()`), uid persisted by Firebase across restarts. The existing `deviceId` UUID is **kept** as the data path.
- **Admin identity** = the parent's existing **email/password** account (used only by the dashboard and the maintenance job — never shipped in the APK).
- **Authorization registry** (new, admin-write-only):
  ```
  deviceAuth/{uid}         // one doc per enrolled device, written ONLY by an admin
    deviceId:  "<existing random UUID>"   // binds this uid → its data path
    authorized: true | false              // revocation switch
    enrolledAt, label, lastSeen
  admins/{uid}             // one doc per admin principal (bootstrapped once in console)
    true
  enrollRequests/{uid}     // device-written request awaiting approval (device CANNOT set authorized)
    deviceId, requestedAt, model
  ```

### 2.3 Enrollment & authorization flow (no server)

```
Device (child phone)                        Parent (dashboard, signed in as admin)
─────────────────────                       ───────────────────────────────────────
1. signInAnonymously()  → uid
2. read deviceAuth/{uid}
      ├─ authorized==true → run normally (uploads allowed by rules)
      └─ missing/false → write enrollRequests/{uid}
                         {deviceId, model, requestedAt}
                         show "Waiting for parent approval" + a short 6-char code
                                                 3. sees pending request (code shown on phone)
                                                 4. taps Approve → writes
                                                    deviceAuth/{uid} = {deviceId, authorized:true,...}
                                                    deletes enrollRequests/{uid}
5. device's listener on deviceAuth/{uid}
   flips to authorized → uploads begin
```

- **One-time pairing code** on the device screen, matched by the parent, prevents approving a stranger's uid.
- **Independently revocable:** parent sets `authorized:false` (or deletes the doc, or disables the user in the Firebase console) → rules reject that uid on the next request. No redeploy.
- **Self-authorization impossible:** `deviceAuth/*` and `admins/*` are writable only by an admin (Phase 3 rules). The device can *read* its own `deviceAuth/{uid}` and *create* an `enrollRequests/{uid}`, nothing more.

### 2.4 Android code changes (sign-in only; capture untouched)

| File | Change |
|------|--------|
| `Config.kt` | **Remove** `LOGIN_EMAIL`/`LOGIN_PASSWORD`. Keep `deviceId()`. Add nothing secret. |
| new `DeviceAuth.kt` | `ensureSignedIn{}` helper: `signInAnonymously()`, then gate on `deviceAuth/{uid}.authorized`. Central replacement for the 4 scattered sign-in sites. |
| `MonitorService.kt:235-241`, `CallNotificationListenerService.kt:386-390`, `SecurityLog.kt:51-57`, `MainActivity.kt:~289` | Call `DeviceAuth.ensureSignedIn{}` instead of `signInWithEmailAndPassword(Config.…)`. |
| `MainActivity.kt` | Add a small **enrollment panel**: shows uid short-code + "waiting for approval" / "authorized ✓". No new permissions. |
| `ShotUploader.kt:46`, `ScreenService.kt:289`, `MediaHarvester.kt:62`, `TextLogger.kt:127` | **No logic change** — they already gate on `currentUser != null`; they simply now see an anonymous, authorized user. |
| `google-services.json` | unchanged. |

Enable **Anonymous** provider in Firebase Console → Authentication. (Email/Password stays enabled for the parent/admin + maintenance.)

---

## Phase 3 — Firestore Security Rules & test cases

### 3.1 New file: `dashboard/firestore.rules` (+ register it in `firebase.json`)

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // ---- helpers ----
    function isSignedIn() { return request.auth != null; }
    function isAdmin()    { return isSignedIn()
                              && exists(/databases/$(database)/documents/admins/$(request.auth.uid)); }
    // This uid is an authorized device, and the device doc it targets is the one it was bound to.
    function deviceAuth() { return get(/databases/$(database)/documents/deviceAuth/$(request.auth.uid)).data; }
    function isAuthorizedDevice() {
      return isSignedIn()
        && exists(/databases/$(database)/documents/deviceAuth/$(request.auth.uid))
        && deviceAuth().authorized == true;
    }
    function ownsDevice(deviceId) { return isAuthorizedDevice() && deviceAuth().deviceId == deviceId; }

    // ---- admin registry: readable by admins, writable by NO client (console/Blaze only) ----
    match /admins/{uid} {
      allow read: if isAdmin();
      allow write: if false;
    }

    // ---- authorization registry: device reads its own; only admin writes ----
    match /deviceAuth/{uid} {
      allow read:  if isAdmin() || (isSignedIn() && request.auth.uid == uid);
      allow write: if isAdmin();           // devices can NEVER set their own authorization
    }

    // ---- enrollment requests: device creates/reads ITS OWN; admin reads/deletes ----
    match /enrollRequests/{uid} {
      allow read:   if isAdmin() || (isSignedIn() && request.auth.uid == uid);
      allow create: if isSignedIn() && request.auth.uid == uid
                      && !('authorized' in request.resource.data);   // cannot smuggle authorization
      allow update, delete: if isAdmin();
    }

    // ---- device data tree ----
    match /devices/{deviceId} {
      // Admin (dashboard) full access. Device may read its own doc and update ONLY non-admin fields.
      allow read:   if isAdmin() || ownsDevice(deviceId);
      allow create: if isAdmin() || ownsDevice(deviceId);
      allow update: if isAdmin()
                    || ( ownsDevice(deviceId)
                         // device may write telemetry, never admin/authorization fields
                         && !request.resource.data.diff(resource.data).affectedKeys()
                              .hasAny(['captureIntervalMs','chatCaptureIntervalMs','captureOnClick',
                                       'captureText','zones','authorized','ownerUid']) );
      allow delete: if isAdmin();

      // Device WRITES its telemetry/evidence; admin reads (and deletes/curates) everything.
      match /{sub}/{docId=**} {
        allow read:   if isAdmin() || ownsDevice(deviceId);
        allow create: if isAdmin() || ownsDevice(deviceId);
        allow update: if isAdmin() || ownsDevice(deviceId);
        allow delete: if isAdmin();                      // only the parent curates/deletes
      }

      // 'commands' flow the other way: admin issues, device marks done.
      match /commands/{cmdId} {
        allow read:   if isAdmin() || ownsDevice(deviceId);
        allow create, delete: if isAdmin();
        allow update: if isAdmin()
                      || ( ownsDevice(deviceId)
                           && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['done']) );
      }
    }

    // ---- default deny ----
    match /{document=**} { allow read, write: if false; }
  }
}
```

Notes:
- `commands` is carved out so a device can only flip `done`, matching `ScreenService`/`CaptureAccessibilityService` which `update("done", true)`.
- Admin-only `delete` matches reality: deletion/curation happens from the dashboard and the maintenance job (admin identity), never from the phone.
- `admins/*` is write-`false` for all clients; the first admin doc is created **once** by hand in the console (or via a Blaze Function later).

### 3.2 Test cases (`@firebase/rules-unit-testing` against the emulator)

Design tests to run in Phase 6 (emulator, no production contact):

1. **Unauthenticated** → every read/write denied (incl. `devices/*`, `deviceAuth/*`). ✗
2. **Anonymous but not enrolled** (`deviceAuth/{uid}` missing) → device data writes denied; may `create enrollRequests/{uid}`; may read own `deviceAuth/{uid}` (missing). ✗ on data.
3. **Enrolled device A** → can R/W `devices/A/**`, can flip `commands.done`; **cannot** read/write `devices/B/**`; **cannot** modify `devices/A.captureIntervalMs`; **cannot** write `deviceAuth/A.authorized`. ✓/✗ as specified.
4. **Revoked device A** (`authorized:false`) → all device data writes denied immediately. ✗
5. **enrollRequests smuggling** → create with `authorized:true` in payload denied. ✗
6. **Admin** → R/W across all devices, can write `deviceAuth/*`, delete subcollections, issue commands. ✓
7. **Device tries admin ops** → write `admins/*`, write another device's `deviceAuth`, delete a subcollection → denied. ✗
8. **Cross-device read** → device A reading `enrollRequests/B` or `deviceAuth/B` denied. ✗

A `package.json` test script + emulator config will be added under a new `dashboard/test/` folder (dev-only, not deployed).

---

## Phase 4 — Historical data migration plan (no deletes, no overwrites)

**Principle: bind identity to existing paths; never move or rewrite production documents.**

### 4.1 Steps

1. **Author rules + tests** (Phase 3) and validate on the **emulator** only.
2. **Bootstrap admin:** in the Firebase console, create `admins/{parentUid}` for the parent account's uid (one doc). Verify the dashboard still reads under the new rules while devices still use the old shared login (old login = also satisfies `isSignedIn()`; see dual-auth below).
3. **Enroll the existing device(s) without moving data:** for each current `devices/{UUID}`, the parent approves the device's **new anonymous uid** and the `deviceAuth/{uid}.deviceId` is set to that **same existing UUID**. The device keeps writing to its original path → **all history, Cloudinary folders, `cldTrash`, and dashboard caches keep working untouched.**
4. **Ship the new APK** (anonymous + enrollment). The device signs in anonymously, requests enrollment, parent approves, uploads resume to the same path.
5. **Flip rules to strict** once the device is enrolled and verified (remove the transition allowance in 4.2).
6. **Rotate secrets:** change the old shared account password (now unused by the app), and rotate the Cloudinary key/secret (F6). Old APKs stop working — intended.

### 4.2 Dual-auth transition (zero downtime)

To avoid a flag-day, the first rules deployment keeps a **time-boxed** allowance so an old-APK device (still using the shared login) keeps writing while you roll the new APK:

```javascript
// TEMPORARY during migration — remove at step 5.
function isLegacyShared() { return isSignedIn()
   && request.auth.token.email == 'THE_OLD_SHARED_EMAIL'; }
// add "|| isLegacyShared()" to device-tree create/update ONLY, never to deviceAuth/admins.
```

This never weakens the authorization/admin registries — only the data tree, and only until the new APK is confirmed. After removal, the old shared credential is dead.

### 4.3 Rollback

Rules are versioned in the console; keep the pre-change ruleset exported to `dashboard/firestore.rules.prev`. Rolling back = redeploy the previous ruleset. No data is touched at any point, so rollback is instant and lossless.

---

## Cloudinary review (Objective 5)

**Audit in the Cloudinary console (settings I cannot read from source):** for the `familysafety` unsigned preset — allowed **formats** (restrict to webp/jpg/png + mp4/m4a/aac), **max file size** (cap, e.g. ≤2 MB image / ≤40 MB video to match `MediaCloud.MAX_BYTES`), **folder** (force `familysafety/`), **resource types**, **moderation/abuse** (enable `access_mode=authenticated`? — but note the dashboards load `cldUrl` directly, so images are currently **public by URL**).

**Recommendation (phased, because it changes the upload path):**
- **Now (low-risk):** lock the unsigned preset to the folder, formats, and size ceiling above; enable Cloudinary's upload size/rate abuse controls. No app change.
- **Later (needs Blaze or the PC job):** move to **signed uploads**. The maintenance PC already does signed uploads (`cld_upload()` in `fs_maintenance.py:208`). True server-signed uploads from the phone would need a signing endpoint (Cloud Function/Blaze). Interim: unsigned-but-restricted preset is acceptable for a family-scale app; signed uploads are the hardening target.
- Consider delivering screenshots via **authenticated/signed Cloudinary URLs** so a leaked `cldUrl` isn't world-readable — this is a dashboard + preset change, evaluate separately as it affects grid loading.

This is explicitly **not** part of the auth migration and will not touch capture code.

---

## Maintenance script hardening (Objective 6)

Changes to `maintenance/fs_maintenance.py` (admin stays off the phone):

| Current | Change |
|---------|--------|
| Reads `Config.kt` for `LOGIN_EMAIL/PASSWORD` (`:33,89-91`) | **Remove.** After F1, the app has no password to read. Take admin creds from **env vars** `FS_ADMIN_EMAIL` / `FS_ADMIN_PASSWORD` (or a secrets manager / OS keychain). |
| `API_KEY` hardcoded (`:35`) | Move to env `FS_FIREBASE_API_KEY` (not secret, but keep config out of code). |
| Cloudinary secret in `config.json` | Keep out of git (already git-ignored). Prefer env `FS_CLD_API_KEY/SECRET` or an OS secret store; **rotate** the current secret (F6). `config.json` keeps only non-secret tuning. |
| Admin == device account | Admin is now a **distinct** account (the parent's), used only by dashboard + this script. |

The script continues to work under the new rules because the parent account is in `admins/{uid}` → `isAdmin()` grants it full read/write/delete exactly as today.

---

## Firebase App Check (Play Integrity) — evaluation (Objective)

- **What it adds:** ensures Firestore/Cloudinary-adjacent requests come from **your genuine, unmodified app** on a genuine device — blocks a thief who extracted credentials from using them off-device. Complements (does not replace) rules + enrollment.
- **Setup:** add the App Check SDK + Play Integrity provider in the app; register the app's SHA-256 signing cert and link the Play Integrity API in Google Cloud console; enable App Check enforcement for Firestore (and Auth) in the Firebase console.
- **Compatibility:** Play Integrity needs the app distributed in a way Google can attest. A **debug build / sideloaded APK** (your current flow — `adb install`) needs a **debug provider token** registered, or attestation fails and all requests are blocked. This is the main rollout risk for your sideloaded distribution.
- **Rollout:** ship with App Check in **monitoring (unenforced)** mode first, watch the console's verified/unverified split for a week, register debug tokens for your test phones, then **flip enforcement on**. Enforcement before monitoring would hard-block the device.
- **Billing:** App Check + standard Play Integrity requests are free within quota; **no Blaze required** for basic enforcement. Recommended as Phase-2 hardening *after* enrollment + rules are stable.

---

## Every file this upgrade would modify or add (Phase 5 preview — not yet changed)

**Android (`app/src/main/java/com/example/familysafety/`)**
- `Config.kt` — remove shared credentials; keep `deviceId()`.
- `DeviceAuth.kt` *(new)* — anonymous sign-in + authorization gate.
- `MonitorService.kt`, `CallNotificationListenerService.kt`, `SecurityLog.kt`, `MainActivity.kt` — swap sign-in call to `DeviceAuth`; `MainActivity` gains the enrollment panel.
- *(App Check, Phase-2)* `build.gradle.kts` + app init — App Check + Play Integrity deps.
- `Config.kt.example` — drop password placeholder; document enrollment.

**Firestore rules & tests**
- `dashboard/firestore.rules` *(new)*, `dashboard/firebase.json` — register the rules.
- `dashboard/firestore.rules.prev` *(new)* — rollback copy.
- `dashboard/test/` *(new, dev-only)* — emulator + `@firebase/rules-unit-testing` cases from Phase 3.2.

**Dashboard (admin)**
- `dashboard-live/public/js/app.js` (+ single-file `dashboard/public/index.html`) — add an **Enrollment / Devices** admin view (approve/revoke `deviceAuth`, see `enrollRequests`). Login unchanged (still the parent account).

**Maintenance**
- `maintenance/fs_maintenance.py` — read admin creds + API key from env/secrets; stop reading `Config.kt`.
- `maintenance/config.json` — strip secrets to env; keep only tuning (and rotate the Cloudinary secret).

**Console / out-of-repo (one-time, you perform)**
- Enable Anonymous provider; create `admins/{parentUid}`; rotate old shared password + Cloudinary secret; (Phase-2) App Check + Play Integrity + debug tokens.

---

## Open decision before Phase 5

The recommended design is **free-tier (Anonymous + admin-approved enrollment + rules)**, needing **no Blaze and no server**. The **custom-token** variant is cleaner (claims instead of a registry) but needs a Cloud Function and **Blaze billing**, which was previously rejected for this project. App Check enforcement is free but must be rolled out in monitoring mode first because you sideload debug APKs.

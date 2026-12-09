# Communication History — Feasibility & Implementation Plan

**Project:** FamilySafety (Android capture agent + Firebase backend + web dashboard)
**Status:** Analysis only — **no code has been changed.** Awaiting your approval before implementation.
**Date:** 2026-11-25

---

## 0. Scope & ground rules (the plan is built on this)

This plan assumes FamilySafety continues to run as **disclosed, enrolled monitoring** — your own minor children, or devices whose user knows monitoring is on. The existing app already enforces this posture, and the plan **keeps it**:

- Every capture service already shows a **permanent, non-removable notification** ("Family Safety — screen monitoring on", "Location and activity are shared with your parent"). Nothing in this plan hides, removes, or weakens those indicators.
- New capture (address book) uses a **standard, user-visible Android permission**, requested on-device.
- No bypassing of app encryption, no reading other apps' private databases, no accessibility tricks to defeat a platform restriction.

If the intended use ever shifts to an adult who doesn't know, this design should not be used — and the honest technical ceilings below mean it wouldn't do what covert tools claim to anyway.

---

## 1. What I inspected

**Capture agent** — `app/src/main/java/com/example/familysafety/`, Kotlin + Firebase (Auth + Firestore):

| File | Role |
|---|---|
| `MonitorService.kt` (629 ln) | Foreground service: location, geofences, **call log** (`READ_CALL_LOG`, with deletion detection), app-usage sessions, retention cleanup, health reporting |
| `CaptureAccessibilityService.kt` (379 ln) | Screenshot capture (periodic + on-tap), delete-burst evidence, on-device foreground classification (chat/call/reel/video/web/game) |
| `CallNotificationListenerService.kt` (392 ln) | **Reads notifications** → logs every notification as text, **parses `MessagingStyle` into per-message records**, app-call metadata, notification images |
| `ScreenService.kt` | Legacy MediaProjection capture path |
| `Config.kt` | Hardcoded single Firebase login + device id |

**Backend** — Firebase Firestore, rooted at `devices/{deviceId}`. Existing subcollections: `screens`, `hours`, `notifications`, `notifImages`, `appCalls`, `callLogs`, `locations`, `geofences`, `geofenceEvents`, `activity`, `commands`, `flags`, `recycleBin`, `parts`.

**Dashboard** — `dashboard/public/index.html` (single-file, ~5,356 lines, vanilla JS + Firebase compat SDK + Leaflet + JSZip). Already contains a conversation/chat layer: `buildConvs()`, `openChat()`, `renderChat()`, `notifConv()`, chat photo gallery.

---

## 2. Feasibility — the most important section

### 2.1 Headline: most of requirements #1 and #2 already exist

| Your requirement | Current state |
|---|---|
| **1. Message History** (content, sender, recipient, timestamp, source app) | **Largely built.** `logMessagingStyle()` writes each message to `notifications` with `text, sender, dir (in/out), conv, group, package/app, time, img`, deduped by a SHA-1 `stableId`. |
| **2. Conversation chat UI** | **Largely built.** `renderChat()` renders chat bubbles, day separators, in/out sides, inline photos, "load older". |
| **3. Contact Details** | **Missing.** No contact entity exists. |
| **4. Contact name-change history** | **Missing.** Names are only derived per message and are not versioned. |
| **5. Historical tracking, no overwrite** | **Partial.** `callLogs` and `notifications` are append/dedup; contact details/names are not versioned. |
| **6. Contact activity timeline** | **Missing.** Messages, calls, and app-calls live in separate collections and separate dashboard views. |
| **7. Backend dedupe/no-loss** | **Partial.** Deterministic ids exist; needs a contact key to unify. |
| **8. UI screens** | **Partial.** Chat exists; no contact profile / timeline / details screens. |

**So the real new work is a contact identity + history layer** that unifies data you already collect, plus one new capture source (the address book). This is far smaller and safer than "intercept everything."

### 2.2 Hard technical ceilings (and the honest alternative)

These are platform limits, not implementation choices. The plan respects them instead of faking around them:

1. **Message text comes only from notifications — never from the apps' databases.** Consequences you must accept:
   - Only messages that **raise a notification** are captured. A chat opened/read before the notification posts, muted chats, and notifications dismissed faster than the listener runs can be missed.
   - Only the **notification preview text** is captured. Long messages may be truncated by the app; "📷 Photo" style placeholders appear when the app doesn't attach the image.
   - **Disappearing / view-once messages**: captured only if they generated a notification with text; media usually isn't shared to the listener.
   - **Recipient** of outgoing messages is usually not in the notification — we infer `dir=out` and attribute to the conversation, not a named recipient.
   - *Alternative already in place:* periodic + on-tap **screenshots** fill gaps and already catch deletes (the delete-evidence burst). The two sources complement each other.

2. **End-to-end encrypted content cannot be read** from WhatsApp/Signal/etc. storage by any third-party app. We will not attempt it. Notifications + screenshots are the only sanctioned windows.

3. **Contact identity is heuristic, not exact.** Notifications carry a **display name**, not a stable id or phone number. Call logs carry a **number + cached name**. There is no reliable key linking "WhatsApp: John" to a phone number. Therefore:
   - Name-change detection is **reliable within a single channel** (same number in call log; same address-book contact id) but **best-effort across channels** (linking an app display name to a number).
   - A display-name change is **ambiguous** — "John → David" could be a rename *or* a different person. The design records both interpretations and lets you confirm/merge in the dashboard rather than guessing silently.

4. **Address book (`READ_CONTACTS`) is the one clean new source** for requirements #3 and #4: stable `lookupKey`, real display name, numbers, org/title. It cleanly detects **address-book renames over time**. It is a normal declarable permission (visible to the device user). It still won't magically link to app display names — but it gives true "contact details" and the most reliable name history.

### 2.3 Per-mechanism capability summary

| Mechanism | Already used? | Gives us | Limits |
|---|---|---|---|
| NotificationListener | Yes | Message text, sender, in/out, conv, images, call events | Notification-only, preview text, misses silent/read msgs |
| AccessibilityService (screenshots) | Yes | Visual ground truth, delete evidence | Image only (not structured text), battery/storage, ~1 shot/sec |
| Call log (`READ_CALL_LOG`) | Yes | Number, cached name, type, duration, deletion | SIM calls only; number→identity still needs contacts |
| **ContactsProvider (`READ_CONTACTS`)** | **No — proposed** | **Real contact details + reliable name history** | Address book only; doesn't resolve app pushnames |
| Reading app DBs / E2E content | No | — | **Impossible / out of scope** |

---

## 3. Target architecture — the contact layer

Add one new concept: a **Contact** record per device that acts as a stable identity, with everything else linking to it.

```
devices/{deviceId}/
  contacts/{contactId}                     # NEW — the stable identity
      displayName         (current best name)
      kind                ("address_book" | "phone_number" | "app_conversation")
      lookupKey           (ContactsContract lookup key, if address-book sourced)
      number              (E.164 if known)
      apps                [ "com.whatsapp", ... ]   # channels seen for this contact
      convKeys            [ "com.whatsapp|john", ... ] # conversation keys merged in
      firstSeen, lastSeen
      mergedFrom          [contactId,...]   # audit trail if you merge duplicates

  contacts/{contactId}/nameHistory/{autoId}  # NEW — requirement #4 & #5
      name, source ("address_book"|"callLog"|"notif"), app?, changedAt, previousName

  contacts/{contactId}/details/{autoId}      # NEW — versioned snapshots, never overwritten
      snapshotAt, number[], email[], org, title, source

  contacts/{contactId}/timeline/{autoId}     # NEW — requirement #6 (denormalized index)
      type ("message"|"call"|"appCall"|"nameChange"|"detailChange")
      time, ref (path to source doc), summary, app?, dir?
```

**Linking rules (deterministic, dedup-safe):**
- `notifications` docs gain an optional `contactId` (resolved at ingest by conversation key / display name).
- `callLogs` docs gain `contactId` (resolved by number → address-book lookup).
- Address-book sync writes `contacts` of `kind=address_book` keyed by a hash of `lookupKey` (stable across renames).
- The **timeline** is an append-only denormalized index so a contact page loads with one query instead of fan-out across five collections.

**Why a denormalized timeline:** the dashboard is Firestore-client-only (no server). Merging messages + calls + app-calls per contact on the client is possible but slow at history scale; a pre-built `timeline` subcollection keeps the contact page fast and is cheap to append on write.

---

## 4. Database schema changes (summary)

**New collections:** `contacts`, `contacts/*/nameHistory`, `contacts/*/details`, `contacts/*/timeline`.
**Added fields:** `contactId` on `notifications` and `callLogs`; optional `pushKey` on `notifications` to stabilize conversation identity across display-name changes.
**No destructive changes.** Existing docs stay valid; `contactId` is additive and back-fillable. Retention/recycle-bin logic is unchanged; name/detail history is **exempt from cleanup** (it's small and the point is permanence).

---

## 5. Agent (capture) changes & backend "API"

There is no REST API — the agent writes directly to Firestore. New/changed writes:

1. **New `ContactsSyncService` (or a poll inside `MonitorService`)** — requires new `READ_CONTACTS` permission:
   - On change (ContactsContract observer) + periodic poll, read address book, upsert `contacts/{hash(lookupKey)}`.
   - On any name/detail difference vs. last snapshot → append `nameHistory` / `details` (never overwrite). This is the reliable engine for requirements #3–#5.
2. **`CallNotificationListenerService`** — at message ingest, resolve `contactId` (by conv key / sender name, and by number where available) and stamp it on the `notifications` doc; append a `timeline` entry.
3. **`MonitorService.uploadCallLog()`** — resolve `contactId` by number; append `timeline` entry; when `CACHED_NAME` for a number changes, append `nameHistory`.
4. **Conversation stability** — persist a mapping so a renamed WhatsApp chat keeps one `contactId` instead of forking into a new conversation (today's `package|conv` key forks on rename — this is the concrete bug behind requirement #5).

All writes keep the existing deterministic-id / `SetOptions.merge()` discipline so re-runs don't duplicate.

---

## 6. UI design (web dashboard)

Reuse existing styles (`.conv`, `.av`, `.bub`, `.msg`, `avatarColor()`, chat view). Add:

1. **Contacts list** (new sidebar entry next to Notifications) — avatar, current name, channels (WhatsApp/call/etc.), last activity, message/call counts. Search + app filter, same pattern as `renderNotifs()`.
2. **Contact profile screen** with tabs:
   - **Timeline** — unified chronological feed (messages, calls, app-calls, name/detail changes) from the `timeline` subcollection.
   - **Conversations** — reuses the existing `renderChat()` chat view, now scoped to the contact (may span several app conversations if merged).
   - **Details** — current number/email/org, with a **"Name history"** panel ("John → David, changed 12 Mar 2026") and a details-version history.
3. **Merge/confirm tool** — let you link duplicate or renamed conversations into one contact (handles the ambiguous-rename case honestly instead of auto-guessing).
4. Existing Notifications/Calls views stay; contact pages are an additive lens over the same data.

---

## 7. Security issues to address alongside this (important)

Adding richer personal content (full contact details, unified history) raises the stakes on the current backend posture. Flagging now because the feature makes these worse if unaddressed:

1. **Single shared credential hardcoded in `Config.kt`.** Every installed APK carries the same Firebase login in plaintext; anyone who decompiles one APK gets read/write to **the entire Firestore project (all devices)**. This is the top risk and it compounds as we add message/contact content. *Recommendation: move to per-device auth (Firebase Anonymous or custom token) and lock down access.* (I did not reproduce the credential value here; it's in `Config.kt`.)
2. **Confirm Firestore security rules.** No `firestore.rules` file is in the repo — verify in the Firebase console that rules restrict each device to its own document subtree and restrict dashboard reads to the owner. With content this sensitive, default/open rules would be a serious exposure.
3. **Message/contact content is stored unencrypted** (base64 in Firestore). Acceptable only behind (1) and (2). Consider documenting a retention policy for history too.

These can be a phase of this work or a separate task — your call — but the plan shouldn't ship more PII onto an open backend.

---

## 8. Phased implementation plan

Each phase is independently shippable and reviewable. No existing behavior is removed.

- **Phase 0 — Backend hardening (recommended first).** Per-device auth + Firestore rules + confirm console config. *Gate before adding more PII.*
- **Phase 1 — Contact identity layer (read-only derive).** Dashboard-side: build `contacts` by deriving from existing `notifications` + `callLogs` (no agent change, no new permission). Ships a Contacts list + basic profile immediately from data you already have.
- **Phase 2 — Address book sync.** Add `READ_CONTACTS` + `ContactsSyncService`; populate real `contacts/details` + `nameHistory`. Reliable name-change tracking (#3, #4).
- **Phase 3 — Conversation-identity stability + `contactId` stamping** in the agent; fixes history forking on rename (#5), links messages/calls to contacts.
- **Phase 4 — Unified timeline.** `timeline` subcollection + contact profile Timeline tab (#6).
- **Phase 5 — Merge/confirm tool + polish.** Manual contact merge, name-change review, search/filter parity.

**Dependencies:** Phase 1 stands alone. Phase 4 benefits from Phases 2–3 but can start from Phase 1 data. Phase 0 is independent and should lead.

---

## 9. Open questions before I implement

1. **Phase 0 first?** Do you want backend hardening (per-device auth + rules) done before adding contact PII, or tracked separately?
2. **`READ_CONTACTS`** — OK to add the address-book permission (needed for true contact details and reliable name history)? Without it, Phase 1 still works from derived data but details/name-history are weaker.
3. **Rename handling** — auto-merge likely-same contacts, or always keep them separate until you confirm in the merge tool? (I recommend confirm-to-merge, to avoid silently joining two different people.)
4. **Scope of "all activity"** — include geofence/location and app-usage events on the contact timeline where relevant, or keep the timeline to communication only (messages/calls)?

---

*No files other than this plan have been created or modified. Tell me which phases to proceed with (and your answers to §9) and I'll start there.*

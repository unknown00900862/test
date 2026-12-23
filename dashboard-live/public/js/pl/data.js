// Parent Link data layer: every Firestore read/write the Parent Link Management module makes.
// Schema contract shared with the Parent Link Android app (com.proxima.parentcontrol):
//   pairingCodes/{CODE}
//   families/{parentUid}                       (familyId = the signed-in parent's uid)
//   families/{parentUid}/children/{childId}    device doc: telemetry + settings + rules{...}
//     commands/{actionId}  apps/{pkg}  requests/{id}  tamper/{id}  locations/{id}  usageDays/{day}
// Security rules (ParentControl/firestore.rules) only let the parent touch their own family.
import { auth, db, collection, doc, getDoc, getDocs, query, where, orderBy, limit, onSnapshot, setDoc, updateDoc, deleteDoc, writeBatch, increment, deleteField, storageUrl, storageDelete } from "../fb.js";
import { FieldPath, arrayUnion, arrayRemove } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const uid = () => (auth.currentUser && auth.currentUser.uid) || null;
export const email = () => (auth.currentUser && auth.currentUser.email) || "";

const famRef = () => doc(db, "families", uid());
export const childrenCol = () => collection(db, "families", uid(), "children");
export const childRef = (cid) => doc(db, "families", uid(), "children", cid);
export const childSub = (cid, name) => collection(db, "families", uid(), "children", cid, name);

// ---------- action types (must match Command.Type on the device) ----------
export const A = {
  LOCK_NOW: "lock_now", PAUSE: "pause", RESUME: "resume", SYNC_RULES: "sync_rules", GRANT_BONUS: "grant_bonus",
  APPLY_POLICY: "apply_policy", REFRESH_APPS: "refresh_apps", UNINSTALL_APP: "uninstall_app",
  LOCATE_NOW: "locate_now", REFRESH_STATUS: "refresh_status", UNENROLL: "unenroll",
};
export const ACTION_LABEL = {
  lock_now: "Lock now", pause: "Pause", resume: "Resume", sync_rules: "Sync settings", grant_bonus: "Bonus time",
  apply_policy: "App rule", refresh_apps: "Refresh apps", uninstall_app: "Uninstall app", locate_now: "Locate now",
  refresh_status: "Refresh status", unenroll: "Disconnect device", hide_icon: "Hide Parent Link (retired)",
};
export const STATUS = {
  pending: ["Pending", ""], delivered: ["Delivered", "warn"], succeeded: ["Done", "ok"], failed: ["Failed", "bad"],
  unsupported: ["Not supported", "bad"], awaiting_user: ["Waiting for child", "warn"],
};

export const DEFAULT_RULES = {
  dailyLimitMinutes: 120, dailyLimitEnabled: false,
  bedtime: { enabled: false, startMinuteOfDay: 21 * 60, endMinuteOfDay: 7 * 60, days: [1, 2, 3, 4, 5, 6, 7] },
  blockedPackages: [], bonusMinutesToday: 0, pausedUntilEpochMs: 0,
  lockLocation: false, protectAccessibility: true, protectPowerOff: true, locationIntervalMinutes: 15,
  webFilterEnabled: false, blockedCategories: [], blockedDomains: [],
  hiddenPackages: [], disabledPackages: [], appLimits: {}, appSchedules: {}, installApproval: false,
  approvedPackages: [], kidLauncher: false, blockUnknownSources: false, cameraDisabled: false,
  updatedAtEpochMs: 0,
};
export const rulesOf = (child) => Object.assign({}, DEFAULT_RULES, (child && child.rules) || {});

/**
 * Issue an auditable action: unique id, authenticated parent, target device, type, timestamp,
 * status (the device moves it pending → delivered → succeeded/failed), error, result.
 */
export async function sendAction(cid, type, payload = {}) {
  const ref = doc(childSub(cid, "commands"));
  const now = Date.now();
  const clean = {}; Object.keys(payload).forEach((k) => { clean[k] = String(payload[k] == null ? "" : payload[k]); });
  await setDoc(ref, {
    id: ref.id, type, payload: clean, issuedAtEpochMs: now, issuedBy: uid(), issuedByEmail: email(),
    targetDeviceId: cid, status: "pending", statusAtMs: now, source: "dashboard",
  });
  return ref.id;
}

/** Change one rules field and send an audited APPLY_POLICY action so the device confirms it. */
export async function setRule(cid, path, value, audit) {
  const fp = new FieldPath("rules", ...path);
  await updateDoc(childRef(cid), fp, value, new FieldPath("rules", "updatedAtEpochMs"), Date.now());
  return sendAction(cid, A.APPLY_POLICY, audit || { change: path.join("."), value: JSON.stringify(value) });
}

/** Add/remove a package in one of the rules' package lists. */
export async function setPkgInList(cid, list, pkg, on, label) {
  await updateDoc(childRef(cid), new FieldPath("rules", list), on ? arrayUnion(pkg) : arrayRemove(pkg),
    new FieldPath("rules", "updatedAtEpochMs"), Date.now());
  const change = { blockedPackages: on ? "Block" : "Unblock", hiddenPackages: on ? "Hide from app drawer" : "Show in app drawer",
    disabledPackages: on ? "Disable app" : "Enable app", approvedPackages: on ? "Approve app" : "Revoke approval" }[list] || list;
  return sendAction(cid, A.APPLY_POLICY, { change, package: pkg, label: label || pkg, value: String(on) });
}

/** Per-app map rules (appLimits / appSchedules). value null removes the entry. */
export async function setPkgMap(cid, map, pkg, value, label) {
  await updateDoc(childRef(cid), new FieldPath("rules", map, pkg), value == null ? deleteField() : value,
    new FieldPath("rules", "updatedAtEpochMs"), Date.now());
  const change = map === "appLimits" ? (value == null ? "Remove daily limit" : "Daily limit " + value + " min")
    : (value == null ? "Remove allowed hours" : "Allowed hours " + hm(value.startMinuteOfDay) + "–" + hm(value.endMinuteOfDay));
  return sendAction(cid, A.APPLY_POLICY, { change, package: pkg, label: label || pkg, value: JSON.stringify(value) });
}

export const hm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
export const parseHm = (s) => { const [a, b] = String(s || "0:0").split(":").map(Number); return (a || 0) * 60 + (b || 0); };

// ---------- pairing ----------
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function newCode() {
  const r = new Uint32Array(8); crypto.getRandomValues(r);
  return Array.from(r, (n) => ALPHABET[n % ALPHABET.length]).join("");
}
export const qrPayload = (code) => "parentlink://pair?c=" + code;

/** New child device (or re-pair an existing one when cid is given). Returns {code, cid, expiresAtMs}. */
export async function createPairing(childName, existingCid) {
  const now = Date.now();
  await setDoc(famRef(), { ownerEmail: email(), updatedAtMs: now, product: "parentlink" }, { merge: true });
  let cid = existingCid;
  if (cid) {
    // Re-pair: unbind the old phone (it loses access immediately) and keep rules/history.
    await updateDoc(childRef(cid), { childUid: deleteField(), pairingCode: deleteField() });
  } else {
    const ref = doc(childrenCol());
    cid = ref.id;
    await setDoc(ref, {
      displayName: childName, parentEmail: email(), parentName: email().split("@")[0] || "Parent",
      createdAtMs: now, rules: DEFAULT_RULES,
    });
  }
  const code = newCode();
  const expiresAtMs = now + 15 * 60000;
  await setDoc(doc(db, "pairingCodes", code), { familyId: uid(), childId: cid, childName, expiresAtMs, claimed: false, createdAtMs: now });
  return { code, cid, expiresAtMs };
}

export const cancelPairing = (code) => deleteDoc(doc(db, "pairingCodes", code)).catch(() => {});

export const renameChild = (cid, name) => updateDoc(childRef(cid), { displayName: name });

/** Delete a device record and its history (client-side, in batches). */
export async function deleteChildData(cid) {
  for (const name of ["commands", "apps", "requests", "tamper", "locations", "usageDays", "geofences"]) {
    for (;;) {
      const snap = await getDocs(query(childSub(cid, name), limit(400)));
      if (snap.empty) break;
      const b = writeBatch(db); snap.docs.forEach((d) => b.delete(d.ref)); await b.commit();
      if (snap.size < 400) break;
    }
  }
  await deleteDoc(childRef(cid));
}

// ---------- requests ----------
export const resolveRequest = (cid, rid, approved) =>
  updateDoc(doc(childSub(cid, "requests"), rid), { status: approved ? "approved" : "denied", resolvedBy: uid(), resolvedAtMs: Date.now() });

export async function grantBonus(cid, minutes) {
  await updateDoc(childRef(cid), new FieldPath("rules", "bonusMinutesToday"), increment(minutes),
    new FieldPath("rules", "updatedAtEpochMs"), Date.now());
  return sendAction(cid, A.GRANT_BONUS, { minutes });
}

// ---------- live listeners ----------
export const watchChildren = (cb, err) => onSnapshot(childrenCol(), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export const watchApps = (cid, cb, err) => onSnapshot(childSub(cid, "apps"), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export const watchRequests = (cid, cb, err) => onSnapshot(query(childSub(cid, "requests"), orderBy("atEpochMs", "desc"), limit(100)), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export const watchActions = (cid, cb, err, n = 150) => onSnapshot(query(childSub(cid, "commands"), orderBy("issuedAtEpochMs", "desc"), limit(n)), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export const watchActivity = (cid, cb, err, n = 300) => onSnapshot(query(childSub(cid, "tamper"), orderBy("atEpochMs", "desc"), limit(n)), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export const watchChildDoc = (cid, cb, err) => onSnapshot(childRef(cid), (d) => cb(d.exists() ? { id: d.id, ...d.data() } : null), err);

// ---------- cloud-synced vault files (opt-in; only what the child chose to sync) ----------
export const watchCloud = (cid, cb, err) => onSnapshot(query(childSub(cid, "vaultCloud"), orderBy("uploadedAtMs", "desc"), limit(1000)), (s) => cb(s.docs.map((d) => ({ id: d.id, ...d.data() }))), err);
export async function cloudFileUrl(file) { return storageUrl(file.storagePath); }
export async function deleteCloudFile(cid, file) {
  if (file.storagePath) await storageDelete(file.storagePath).catch(() => {});
  await deleteDoc(doc(childSub(cid, "vaultCloud"), file.id));
}

export async function locationsSince(cid, fromMs, n = 500) {
  const snap = await getDocs(query(childSub(cid, "locations"), where("atEpochMs", ">=", fromMs), orderBy("atEpochMs", "desc"), limit(n)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function usageToday(cid) {
  const d = new Date(); const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const s = await getDoc(doc(childSub(cid, "usageDays"), key));
  return s.exists() ? s.data() : null;
}

// ---------- derived status ----------
export function connection(child) {
  if (!child || !child.childUid) return { key: "unpaired", label: "Not paired", cls: "" };
  if (child.unenrolledAtMs) return { key: "unenrolled", label: "Disconnected", cls: "bad" };
  const age = Date.now() - (child.lastSeenEpochMs || 0);
  if (child.lastSeenEpochMs && age < 10 * 60000) return { key: "online", label: "Online", cls: "ok" };
  if (child.lastSeenEpochMs && age < 2 * 3600000) return { key: "recent", label: "Seen recently", cls: "warn" };
  return { key: "offline", label: "Offline", cls: "bad" };
}

export const TIER = { device_owner: "Device Owner (managed)", admin: "Device admin", none: "Standard" };
export const ENFORCEMENT = {
  device_owner: ["Android system policy", "ok"], accessibility: ["Parent Link block screen", "ok"], not_enforced: ["Not enforced — Accessibility is off", "bad"],
};
export const LOC_STATUS = {
  ok: ["Sharing", "ok"], sharing_off: ["Off (by you)", ""], background_denied: ["Only while app open", "warn"],
  services_off: ["Location services off", "bad"], permission_denied: ["Permission denied", "bad"],
};

/** Restriction badges for one app given the rules. */
export function appFlags(rules, app) {
  const p = app.packageName || app.id, f = [];
  if ((rules.blockedPackages || []).includes(p)) f.push(["Blocked", "bad"]);
  if ((rules.disabledPackages || []).includes(p)) f.push(["Disabled", "bad"]);
  if ((rules.hiddenPackages || []).includes(p)) f.push(["Hidden", ""]);
  if (app.approval === "pending" && !(rules.approvedPackages || []).includes(p)) f.push(["Awaiting approval", "warn"]);
  if ((rules.appLimits || {})[p]) f.push([rules.appLimits[p] + " min/day", "warn"]);
  const w = (rules.appSchedules || {})[p]; if (w) f.push([hm(w.startMinuteOfDay) + "–" + hm(w.endMinuteOfDay), "warn"]);
  return f;
}

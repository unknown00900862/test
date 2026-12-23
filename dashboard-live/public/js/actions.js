// Write actions shared by every section. Data shapes match the old dashboard exactly, so items
// deleted / flagged / renamed here behave the same there (and vice versa).
import { db, auth, doc, getDoc, sub, getDocs, query, where, orderBy, limit, startAfter, writeBatch, setDoc, deleteDoc, increment, deleteField } from "./fb.js";
import { notifConv, deletePrefs, pendingSync } from "./util.js";
import { isBatchId, batchOf } from "./evstore.js";
import { shotRows } from "./shotstore.js";

// Commits return as soon as the change is applied locally (the UI updates at once); the server
// confirmation continues in the background. Before, every delete awaited the server, so when the
// free daily write quota was used up the promise never settled and "Deleting…" spun forever.
let serverSlow = false;
function settle(p, ms = 2500) {
  pendingSync(1);
  p.then(() => { serverSlow = false; }, (e) => console.warn("sync failed", e)).finally(() => pendingSync(-1));
  return Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, serverSlow ? 30 : ms))]).then((v) => v);
}
function commitFast(b) {
  const p = b.commit();
  const t = setTimeout(() => { serverSlow = true; }, 2500);
  p.finally(() => clearTimeout(t));
  return settle(p);
}
const writeFast = (p) => settle(p);

const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const dref = (dev, ...p) => doc(db, "devices", dev, ...p);

const R2_WORKER = "https://fs-shots.fsshots54b9c695.workers.dev";
/** Delete the cloud files NOW via the Worker (authenticated by the signed-in parent's Firebase
 *  token — no secret in the browser). Takes the cldId lists collected during a permanent delete:
 *  imgIds may hold R2 screenshot ids ("r2:<key>") and/or Cloudinary image ids; vidIds are Cloudinary
 *  audio/video ids. Returns { img, vid } = the Cloudinary/R2 ids that were NOT purged (because the
 *  call failed or Cloudinary isn't configured on the Worker yet) so the caller can still queue those
 *  in cldTrash for the PC maintenance job. On full success both lists are empty. */
export async function cdnPurge(imgIds, vidIds) {
  const keys = [], img = [], vid = [...new Set((vidIds || []).filter(Boolean).map(String))];
  [...new Set((imgIds || []).filter(Boolean).map(String))].forEach((s) => { if (s.startsWith("r2:")) keys.push(s.slice(3)); else img.push(s); });
  if (!keys.length && !img.length && !vid.length) return { img: [], vid: [] };
  const allBack = () => ({ img: [...img, ...keys.map((k) => "r2:" + k)], vid });   // nothing purged → queue everything
  try {
    const u = auth.currentUser; if (!u) return allBack();
    const tok = await u.getIdToken();
    const r = await fetch(R2_WORKER + "/purge", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ keys, img, vid }) });
    if (!r.ok) return allBack();
    const j = await r.json();
    return {   // queue only what the Worker didn't fully remove (e.g. Cloudinary secret not set yet)
      img: [...((j.cldImg || 0) >= img.length ? [] : img), ...((j.r2 || 0) >= keys.length ? [] : keys.map((k) => "r2:" + k))],
      vid: (j.cldVid || 0) >= vid.length ? [] : vid,
    };
  } catch (e) { return allBack(); }
}
/** Strip UI-only fields before writing a doc's data back (id, cached blobs, etc.). */
const clean = (o) => { const r = {}; for (const k in o) if (k !== "id" && !k.startsWith("_")) r[k] = o[k]; return r; };

function hourFields(t) {
  const d = new Date(t || 0); d.setMinutes(0, 0, 0);
  const hs = d.getTime(), day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  return { hourStart: hs, hourEnd: hs + 3600000, hourLabel: d.toLocaleString(undefined, { hour: "numeric" }), day,
    dayLabel: d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" }) };
}

// ===================== recycle bin =====================
/** Move docs into devices/{dev}/recycleBin (restorable 7 days). entries: [{coll, id, data, kind, label, sub}] */
/** Bundled text captures (app v1.41+) live inside bundle docs in events: remove (or edit) items there.
 *  ids = row ids "b~<batch>~<key>"; edit(item) -> item to keep (or null to drop). */
// Screenshot bundles (app v1.50+) live the same way in screens; coll says which.
async function editBatchItems(dev, ids, edit, coll = "events") {
  const per = new Map();
  ids.forEach((id) => { const { batch, k } = batchOf(id); if (!per.has(batch)) per.set(batch, new Set()); per.get(batch).add(k); });
  for (const [batch, keys] of per) {
    const ref = dref(dev, coll, batch);
    const snap = await getDoc(ref).catch(() => null);
    if (!snap || !snap.exists()) continue;
    const d = snap.data();
    const items = (d.items || []).map((it) => (keys.has(it.k) ? edit(it) : it)).filter(Boolean);
    const b = writeBatch(db);
    if (!items.length) b.delete(ref);
    else if (coll === "screens") b.set(ref, { items, n: items.length, important: items.some((x) => x.important) }, { merge: true });
    else b.set(ref, { items, n: items.length, convs: [...new Set(items.map((x) => x.conv).filter(Boolean))] }, { merge: true });
    await commitFast(b);
  }
}
const isBatched = (e) => (e.coll === "events" || e.coll === "screens") && isBatchId(e.id);
/** Run editBatchItems once per collection for a mixed list of bundled entries. */
async function dropBatched(dev, batched) {
  for (const coll of ["events", "screens"]) {
    const ids = batched.filter((e) => e.coll === coll).map((e) => e.id);
    if (ids.length) await editBatchItems(dev, ids, () => null, coll);
  }
}

export async function binAndDelete(dev, entries) {
  // Bundled captures: bin a copy as a normal events doc (so a restore just recreates it), then
  // take the item out of its batch.
  const batched = entries.filter(isBatched);
  if (batched.length) {
    entries = entries.filter((e) => !isBatched(e));
    if (!deletePrefs.permanent) {
      for (const part of chunk(batched, 150)) {
        const b = writeBatch(db);
        for (const e of part) {
          const data = clean(e.data || {}); delete data.k; delete data.t;
          b.set(doc(sub(dev, "recycleBin")), { kind: e.kind, coll: e.coll, origId: "r" + Math.random().toString(36).slice(2, 12), data, fullId: null, storageShot: null, cldId: data.cldId || null,
            label: e.label || "", sub: e.sub || "", deletedAt: Date.now() });
        }
        await commitFast(b);
      }
      writeFast(setDoc(dref(dev), { binCount: increment(batched.length) }, { merge: true }));
    }
    await dropBatched(dev, batched);
  }
  if (!entries.length) return;
  if (deletePrefs.permanent) return hardDelete(dev, entries);
  for (const part of chunk(entries, 150)) {
    const b = writeBatch(db);
    for (const e of part) {
      const data = clean(e.data || {});
      const cldId = data.cldId || null;
      const isStorage = !!(data.thumbUrl || data.fullUrl);
      const fullId = e.coll === "screens" && !data.image && !isStorage && !cldId ? e.id : null;   // old split shot: full in screenFull/{id}
      b.set(doc(sub(dev, "recycleBin")), {
        kind: e.kind, coll: e.coll, origId: e.id, data, fullId, storageShot: isStorage ? true : null, cldId,
        label: e.label || "", sub: e.sub || "", deletedAt: Date.now(),
      });
      b.delete(dref(dev, e.coll, e.id));
    }
    await commitFast(b);
  }
  if (entries.length) writeFast(setDoc(dref(dev), { binCount: increment(entries.length) }, { merge: true }));
}

/** Permanent delete (no recycle bin): one delete op per doc and no extra writes. Deletes have
 *  their own daily allowance, so this keeps working when the write quota is used up. Cloudinary
 *  copies are queued for the maintenance job like a bin purge. */
export async function hardDelete(dev, entries) {
  const batched = entries.filter(isBatched);
  const imgCld = [], vidCld = [];
  if (batched.length) {
    batched.forEach((e) => { if (e.coll === "screens" && e.data && e.data.cldId) imgCld.push(e.data.cldId); });
    await dropBatched(dev, batched); entries = entries.filter((e) => !isBatched(e));
  }
  for (const part of chunk(entries, 400)) {
    const b = writeBatch(db);
    for (const e of part) {
      b.delete(dref(dev, e.coll, e.id));
      const d = e.data || {};
      if (e.coll === "screens" && !d.cldId && !d.image) b.delete(dref(dev, "screenFull", e.id));
      if (d.cldId) (e.kind === "audio" || e.kind === "video" ? vidCld : imgCld).push(d.cldId);
    }
    await commitFast(b);
  }
  // Delete the cloud files now; queue only what couldn't be removed (fallback to the PC job).
  const left = await cdnPurge(imgCld, vidCld);
  if (left.img.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { ids: left.img, at: Date.now() }));
  if (left.vid.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { vids: left.vid, at: Date.now() }));
}

/** Load the bin (newest first). */
export async function loadBin(dev, max = 500) {
  const snap = await getDocs(query(sub(dev, "recycleBin"), orderBy("deletedAt", "desc"), limit(max)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/** Put bin items back where they came from (optionally also flag them important = protected). For
 *  media (audio/video) the base64 chunks were left in place at media/{id}/parts, so the restored
 *  doc plays again with no re-upload. */
export async function restoreBin(dev, items, markImportant = false) {
  for (const it of items) {
    const b = writeBatch(db);
    if (it.data && it.coll && it.origId) {
      b.set(dref(dev, it.coll, it.origId), markImportant ? { ...it.data, important: true } : it.data);
      if (it.kind === "screenshot") b.set(dref(dev, "hours", String(hourFields(it.data.time).hourStart)), { ...hourFields(it.data.time), count: increment(1) }, { merge: true });
      // Chat importance lives in a separate chatFlags doc, not on the message - set it there too.
      if (markImportant && it.kind === "notif" && it.data) {
        const g = { key: (it.data.package || it.data.app || "") + "|" + String(it.label || "").toLowerCase(), name: it.label, app: it.data.app };
        b.set(dref(dev, "chatFlags", chatFlagId(g.key)), { important: true, key: g.key, conv: g.name || "", app: g.app || "", time: it.data.time || Date.now() }, { merge: true });
      }
    }
    b.delete(dref(dev, "recycleBin", it.id));
    await commitFast(b);
  }
  if (items.length) writeFast(setDoc(dref(dev), { binCount: increment(-items.length) }, { merge: true }));
}

/** Restore bin items AND mark them important so they are protected from later bulk deletes. */
export const restoreImportant = (dev, items) => restoreBin(dev, items, true);

/** Delete bin items forever. Also removes an old split shot's full-image doc and a binned media
 *  file's base64 chunks; Cloudinary copies are queued for the maintenance job (it holds the secret) -
 *  screenshots as image resources (ids), audio/video as video resources (vids). */
export async function purgeBin(dev, items) {
  // Binned audio/video kept their base64 chunks at media/{id}/parts - clear them now.
  for (const it of items) {
    if (it.coll === "media" && it.origId) {
      try {
        const parts = await getDocs(sub(dev, "media/" + it.origId + "/parts"));
        for (const part of chunk(parts.docs, 300)) { const b = writeBatch(db); part.forEach((d) => b.delete(d.ref)); await commitFast(b); }
      } catch (e) {}
    }
  }
  const imgCld = [], vidCld = [];
  for (const part of chunk(items, 150)) {
    const b = writeBatch(db);
    for (const it of part) {
      b.delete(dref(dev, "recycleBin", it.id));
      if (it.fullId) b.delete(dref(dev, "screenFull", it.fullId));
      if (it.cldId) (it.kind === "audio" || it.kind === "video" ? vidCld : imgCld).push(it.cldId);
    }
    await commitFast(b);
  }
  const left = await cdnPurge(imgCld, vidCld);   // delete the cloud files now; queue the rest
  if (left.img.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { ids: left.img, at: Date.now() }));
  if (left.vid.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { vids: left.vid, at: Date.now() }));
  if (items.length) writeFast(setDoc(dref(dev), { binCount: increment(-items.length) }, { merge: true }));
}

// ===================== screenshots =====================
const shotEntry = (s) => ({ coll: "screens", id: s.id, data: s, kind: "screenshot",
  label: "Screenshot · " + new Date(s.time || 0).toLocaleTimeString(),
  sub: new Date(s.time || 0).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) });

async function fixHourAfterDelete(dev, hs, removed) {
  const left = await getDocs(query(sub(dev, "screens"), where("time", ">=", hs), where("time", "<", hs + 3600000), limit(1)));
  if (left.empty) writeFast(setDoc(dref(dev, "hours", String(hs)), { count: 0 }, { merge: true }));
  else writeFast(setDoc(dref(dev, "hours", String(hs)), { count: increment(-removed) }, { merge: true }));
}

/** Bin these screenshots (important ones are skipped). Returns {deleted, kept}. */
export async function deleteShots(dev, shots) {
  const del = shots.filter((s) => !s.important), kept = shots.length - del.length;
  if (!del.length) return { deleted: 0, kept };
  await binAndDelete(dev, del.map(shotEntry));
  const perHour = {};
  del.forEach((s) => { const hs = hourFields(s.time).hourStart; perHour[hs] = (perHour[hs] || 0) + 1; });
  for (const hs in perHour) { try { await fixHourAfterDelete(dev, +hs, perHour[hs]); } catch (e) {} }
  return { deleted: del.length, kept };
}

/** Bin every non-important screenshot of an hour folder. */
export async function deleteHourFolder(dev, hour) {
  const he = hour.hourEnd || hour.hourStart + 3600000;
  let cur = null, deleted = 0, kept = 0;
  for (;;) {
    let q = query(sub(dev, "screens"), where("time", ">=", hour.hourStart), where("time", "<", he), orderBy("time"), limit(300));
    if (cur) q = query(q, startAfter(cur));
    const snap = await getDocs(q);
    if (snap.empty) break;
    const rows = shotRows(snap);
    const del = rows.filter((s) => !s.important); kept += rows.length - del.length;
    if (del.length) { await binAndDelete(dev, del.map(shotEntry)); deleted += del.length; }
    cur = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) break;
  }
  writeFast(setDoc(dref(dev, "hours", String(hour.hourStart)), { count: kept }, { merge: true }));
  return { deleted, kept };
}

// writeFast (settle) so these resolve immediately even when the daily write quota is used up
// (a raw setDoc promise never settles while writes are blocked → the ⭐ toggle looked stuck).
export const setShotImportant = (dev, id, v) => isBatchId(id)
  ? editBatchItems(dev, [id], (it) => ({ ...it, important: v }), "screens")
  : writeFast(setDoc(dref(dev, "screens", id), { important: v }, { merge: true }));
export const setHourImportant = (dev, hs, v) => writeFast(setDoc(dref(dev, "hours", String(hs)), { important: v }, { merge: true }));
export const setDayImportant = (dev, day, v) => writeFast(setDoc(dref(dev, "flags", "day_" + day), { important: v, day }, { merge: true }));
export const renameHour = (dev, hs, label) => setDoc(dref(dev, "hours", String(hs)), { label: label || deleteField() }, { merge: true });
export const renameDay = (dev, day, label) => setDoc(dref(dev, "flags", "day_" + day), { label: label || deleteField(), day }, { merge: true });

/** Day flags + custom day names (flags/day_<YYYY-MM-DD>). */
export async function loadDayFlags(dev) {
  const out = {};
  const snap = await getDocs(sub(dev, "flags"));
  snap.forEach((d) => { if (d.id.startsWith("day_")) out[d.id.slice(4)] = d.data(); });
  return out;
}

// ===================== calls =====================
export async function deleteCalls(dev, rows, kind) {
  const del = rows.filter((r) => !r.important);
  const coll = kind === "app" ? "appCalls" : "callLogs";
  await binAndDelete(dev, del.map((r) => ({ coll, id: r.id, data: r, kind: kind === "app" ? "appCall" : "call",
    label: kind === "app" ? (r.contact || "Unknown") : (r.name || r.number || "Unknown"),
    sub: kind === "app" ? (r.app || "") + " · " + (r.media === "video" ? "Video" : "Voice") : (r.type || "") })));
  return { deleted: del.length, kept: rows.length - del.length };
}
export const setCallImportant = (dev, kind, id, v) => writeFast(setDoc(dref(dev, kind === "app" ? "appCalls" : "callLogs", id), { important: v }, { merge: true }));

// ===================== chats =====================
/** Same id encoding as the old dashboard: every non-alphanumeric char -> _<code>_ . */
export const chatFlagId = (key) => "c" + Array.from(String(key)).map((ch) => /[a-zA-Z0-9]/.test(ch) ? ch : "_" + ch.charCodeAt(0) + "_").join("");
export async function loadChatFlags(dev) {
  const s = await getDocs(query(sub(dev, "chatFlags"), where("important", "==", true)));
  return new Set(s.docs.map((d) => d.data().key).filter(Boolean));
}
export const setChatImportant = (dev, g, v) => writeFast(setDoc(dref(dev, "chatFlags", chatFlagId(g.key)),
  v ? { important: true, key: g.key, conv: g.name || "", app: g.app || "", time: g.last || Date.now() } : { important: false }, { merge: true }));

/** Bin every message of these chats; their photos are removed for good (frees storage). */
export async function deleteChats(dev, groups) {
  const entries = [], imgs = [];
  groups.forEach((g) => g.msgs.forEach((m) => {
    entries.push({ coll: "notifications", id: m.id, data: m, kind: "notif", label: g.name || m.app || "Chat",
      sub: m.text ? String(m.text).slice(0, 40) : (m.app || "") });
    if (m.img) imgs.push(m.img);
  }));
  await binAndDelete(dev, entries);
  for (const part of chunk(imgs, 300)) { const b = writeBatch(db); part.forEach((id) => b.delete(dref(dev, "notifImages", id))); try { await commitFast(b); } catch (e) {} }
  return entries.length;
}
export { notifConv };

// ===================== audio / video =====================
/** Ask the phone to upload a failed file again (same flags as the old dashboard). */
export const retryMedia = (dev, id) => setDoc(dref(dev, "media", id), { retryRequested: true, uploadStatus: "pending", nextRetry: 0, retryCount: 0 }, { merge: true });

/** Move audio/video files to the recycle bin (restorable 7 days). The base64 chunks stay at
 *  media/{id}/parts so a restore plays again with no re-upload; purgeBin clears them for good.
 *  Important files are skipped. Returns {deleted, kept}. */
export async function binMedia(dev, rows) {
  const del = rows.filter((m) => !m.important), kept = rows.length - del.length;
  if (del.length) await binAndDelete(dev, del.map((m) => ({
    coll: "media", id: m.id, data: m, kind: m.kind === "video" ? "video" : "audio",
    label: m.fileName || m.id,
    sub: [m.app, m.kind === "video" ? "Video" : "Audio"].filter(Boolean).join(" · "),
  })));
  return { deleted: del.length, kept };
}
/** Remember AI results (transcript / summary) on the media doc so they never need re-running. */
export const saveMediaAI = (dev, id, fields) => writeFast(setDoc(dref(dev, "media", id), { ...fields, aiAt: Date.now() }, { merge: true }));
export const setMediaImportant = (dev, id, v) => setDoc(dref(dev, "media", id), { important: v }, { merge: true });
/** A custom display name the parent typed for a clip (keeps the real fileName untouched). */
export const renameMedia = (dev, id, label) => setDoc(dref(dev, "media", id), { label: label || deleteField() }, { merge: true });

/** Move link/text/tap captures to the recycle bin (restorable 7 days). Important ones are skipped. */
export async function binEvents(dev, rows) {
  const del = rows.filter((d) => !d.important), kept = rows.length - del.length;
  if (del.length) await binAndDelete(dev, del.map((d) => ({
    coll: "events", id: d.id, data: d, kind: "link",
    label: d.url || d.text || d.type || "Link",
    sub: [d.type === "message" ? "Message" : d.type === "tap" ? "Tap" : "Link", d.conv].filter(Boolean).join(" · "),
  })));
  return { deleted: del.length, kept };
}
export const setEventImportant = (dev, id, v) => isBatchId(id)
  ? editBatchItems(dev, [id], (it) => ({ ...it, important: v }))
  : writeFast(setDoc(dref(dev, "events", id), { important: v }, { merge: true }));
/** Permanently remove an uploaded file (its base64 chunks first, then the doc). The original stays
 *  on the phone. If it was a Cloudinary file, queue its asset in cldTrash (as a VIDEO resource —
 *  audio is stored as video on Cloudinary) so the maintenance job deletes it from the CDN too. */
export async function deleteMedia(dev, id) {
  let cldId = null;
  try { const d = await getDoc(dref(dev, "media", id)); if (d.exists()) cldId = d.data().cldId || null; } catch (e) {}
  const parts = await getDocs(sub(dev, "media/" + id + "/parts"));
  for (const part of chunk(parts.docs, 300)) { const b = writeBatch(db); part.forEach((d) => b.delete(d.ref)); await commitFast(b); }
  const b = writeBatch(db); b.delete(dref(dev, "media", id)); await commitFast(b);
  if (cldId) {
    const isR2 = String(cldId).startsWith("r2:");
    const left = await cdnPurge(isR2 ? [cldId] : [], isR2 ? [] : [cldId]);   // delete the cloud file now
    if (left.img.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { ids: left.img, at: Date.now() }));
    if (left.vid.length) writeFast(setDoc(doc(sub(dev, "cldTrash")), { vids: left.vid, at: Date.now() }));
  }
}

/** Permanently delete event docs (links/text/taps) by id — used by the "clean up noise" tool. */
export async function purgeEvents(dev, ids) {
  const bat = ids.filter(isBatchId); ids = ids.filter((id) => !isBatchId(id));
  if (bat.length) await editBatchItems(dev, bat, () => null);
  for (const part of chunk(ids, 300)) { const b = writeBatch(db); part.forEach((id) => b.delete(dref(dev, "events", id))); await commitFast(b); }
}

// ===================== phone commands / settings =====================
export const sendCommand = (dev, cmd) => setDoc(doc(sub(dev, "commands")), { ...cmd, done: false, ts: Date.now() });
export const setDeviceFields = (dev, fields) => setDoc(dref(dev), fields, { merge: true });

// ===================== full device wipe (Settings → Danger zone) =====================
// Deletes EVERY Firestore subcollection + the device doc, batched and as fast as the quota allows.
// Stops on the FIRST real error and throws with the collection + a plain reason. The CDN image/
// video files (Cloudinary + Cloudflare R2) can't be deleted from the browser — the delete key is
// never shipped to the public dashboard — so their ids / prefix are queued in the top-level
// `cldWipe/{dev}` docs, which the PC maintenance job purges (R2 by prefix, Cloudinary by id).
const DEVICE_SUBS = ["screens", "screenFull", "notifications", "notifImages", "callLogs", "appCalls",
  "media", "callAudio", "locations", "activity", "events", "contacts", "geofences", "geofenceEvents",
  "commands", "recycleBin", "cldTrash", "chatFlags", "securityEvents", "profileShots", "chatBackups",
  "webHistory", "flags", "hours"];
const NESTED = { media: ["parts"], callAudio: ["parts"], contacts: ["nameHistory"], chatBackups: ["rows"] };

function wipeHint(msg) {
  const m = String(msg || "");
  if (/permission|insufficient|unauthenticated/i.test(m)) return " — check you are signed in and the Firestore rules allow delete.";
  if (/quota|resource-?exhausted|exhausted/i.test(m)) return " — the daily Firestore quota is used up; try again after the 1:30 PM reset.";
  if (/unavailable|network|offline|deadline|transport/i.test(m)) return " — network problem; check your connection and run it again (data already removed stays removed).";
  return "";
}

export async function deleteEntireDevice(dev, onProgress) {
  const prog = (s) => { try { onProgress && onProgress(s); } catch (e) {} };
  const cldImg = new Set(), cldVid = new Set();   // legacy Cloudinary ids (R2 screenshots go by prefix)
  const addId = (id, isVid) => { if (id && !String(id).startsWith("r2:")) (isVid ? cldVid : cldImg).add(id); };
  let total = 0, guard = 0;
  for (const coll of DEVICE_SUBS) {
    const nested = NESTED[coll];
    while (true) {
      prog({ coll, total, scanning: true });
      let snap;
      try { snap = await getDocs(query(sub(dev, coll), limit(200))); }
      catch (e) { throw new Error('Could not read "' + coll + '": ' + (e.message || e) + wipeHint(e.message)); }
      if (snap.empty) break;
      if (coll === "screens" || coll === "screenFull") snap.docs.forEach((d) => { const x = d.data(); addId(x.cldId, false); (x.items || []).forEach((it) => addId(it.cldId, false)); });
      if (coll === "media" || coll === "callAudio") snap.docs.forEach((d) => { const x = d.data(); addId(x.cldId, true); });
      if (nested) {
        for (const d of snap.docs) {
          const x = d.data();
          if (coll === "media" && x.cldId && !(x.chunks > 0)) continue;   // CDN-stored media has no parts subcollection
          for (const ns of nested) {
            try {
              const sn = await getDocs(query(sub(dev, coll + "/" + d.id + "/" + ns), limit(400)));
              for (const part of chunk(sn.docs, 400)) { const b = writeBatch(db); part.forEach((p2) => b.delete(p2.ref)); await b.commit(); }
            } catch (e) { /* nested is best-effort; the parent delete below still runs */ }
          }
        }
      }
      const b = writeBatch(db);
      snap.docs.forEach((d) => b.delete(d.ref));
      try { await b.commit(); }
      catch (e) { throw new Error('Could not delete "' + coll + '": ' + (e.message || e) + wipeHint(e.message)); }
      total += snap.size; prog({ coll, total });
      if (snap.size < 200) break;
      if (++guard > 200000) throw new Error('Safety stop: "' + coll + '" still has documents after 200k deletes — tell me and I will raise the limit.');
    }
  }
  // Delete the cloud files now: the whole R2 screenshot prefix in one call + any Cloudinary ids,
  // authenticated by the parent's Firebase token. Anything that can't be removed now is queued for
  // the PC maintenance job (top-level cldWipe docs survive the device being deleted).
  let r2Done = false;
  try {
    const u = auth.currentUser;
    if (u) {
      const tok = await u.getIdToken();
      const r = await fetch(R2_WORKER + "/deldev", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ dev }) });
      r2Done = r.ok;
    }
  } catch (e) { /* fall back to the queue below */ }
  const left = await cdnPurge([...cldImg], [...cldVid]);
  try {
    if (!r2Done) await setDoc(doc(db, "cldWipe", dev), { dev, at: Date.now(), r2Prefix: "s/" + dev + "/", done: false });
    const imgC = chunk(left.img, 400), vidC = chunk(left.vid, 400);
    for (let i = 0; i < imgC.length; i++) await setDoc(doc(db, "cldWipe", dev + "__i" + i), { dev, ids: imgC[i], at: Date.now() });
    for (let i = 0; i < vidC.length; i++) await setDoc(doc(db, "cldWipe", dev + "__v" + i), { dev, vids: vidC[i], at: Date.now() });
  } catch (e) { /* non-fatal: the Firestore records are already gone */ }
  // The device doc LAST, so a mid-way failure still leaves the device listed to retry.
  prog({ coll: "device record", total });
  try { await deleteDoc(doc(db, "devices", dev)); }
  catch (e) { throw new Error("Could not delete the device record: " + (e.message || e) + wipeHint(e.message)); }
  return { total, cldImg: cldImg.size, cldVid: cldVid.size };
}

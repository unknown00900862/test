// Write actions shared by every section. Data shapes match the old dashboard exactly, so items
// deleted / flagged / renamed here behave the same there (and vice versa).
import { db, doc, getDoc, sub, getDocs, query, where, orderBy, limit, startAfter, writeBatch, setDoc, increment, deleteField } from "./fb.js";
import { notifConv } from "./util.js";

const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const dref = (dev, ...p) => doc(db, "devices", dev, ...p);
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
export async function binAndDelete(dev, entries) {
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
    await b.commit();
  }
  if (entries.length) await setDoc(dref(dev), { binCount: increment(entries.length) }, { merge: true });
}

/** Load the bin (newest first). */
export async function loadBin(dev, max = 500) {
  const snap = await getDocs(query(sub(dev, "recycleBin"), orderBy("deletedAt", "desc"), limit(max)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/** Put bin items back where they came from. */
export async function restoreBin(dev, items) {
  for (const it of items) {
    const b = writeBatch(db);
    if (it.data && it.coll && it.origId) {
      b.set(dref(dev, it.coll, it.origId), it.data);
      if (it.kind === "screenshot") b.set(dref(dev, "hours", String(hourFields(it.data.time).hourStart)), { ...hourFields(it.data.time), count: increment(1) }, { merge: true });
    }
    b.delete(dref(dev, "recycleBin", it.id));
    await b.commit();
  }
  if (items.length) await setDoc(dref(dev), { binCount: increment(-items.length) }, { merge: true });
}

/** Delete bin items forever (also their old full-image docs; Cloudinary copies are queued for the
 *  maintenance job, which holds the Cloudinary secret). */
export async function purgeBin(dev, items) {
  const cld = [];
  for (const part of chunk(items, 150)) {
    const b = writeBatch(db);
    for (const it of part) {
      b.delete(dref(dev, "recycleBin", it.id));
      if (it.fullId) b.delete(dref(dev, "screenFull", it.fullId));
      if (it.cldId) cld.push(it.cldId);
    }
    await b.commit();
  }
  if (cld.length) { try { await setDoc(doc(sub(dev, "cldTrash")), { ids: cld, at: Date.now() }); } catch (e) {} }
  if (items.length) await setDoc(dref(dev), { binCount: increment(-items.length) }, { merge: true });
}

// ===================== screenshots =====================
const shotEntry = (s) => ({ coll: "screens", id: s.id, data: s, kind: "screenshot",
  label: "Screenshot · " + new Date(s.time || 0).toLocaleTimeString(),
  sub: new Date(s.time || 0).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) });

async function fixHourAfterDelete(dev, hs, removed) {
  const left = await getDocs(query(sub(dev, "screens"), where("time", ">=", hs), where("time", "<", hs + 3600000), limit(1)));
  if (left.empty) await setDoc(dref(dev, "hours", String(hs)), { count: 0 }, { merge: true });
  else await setDoc(dref(dev, "hours", String(hs)), { count: increment(-removed) }, { merge: true });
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
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const del = rows.filter((s) => !s.important); kept += rows.length - del.length;
    if (del.length) { await binAndDelete(dev, del.map(shotEntry)); deleted += del.length; }
    cur = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) break;
  }
  await setDoc(dref(dev, "hours", String(hour.hourStart)), { count: kept }, { merge: true });
  return { deleted, kept };
}

export const setShotImportant = (dev, id, v) => setDoc(dref(dev, "screens", id), { important: v }, { merge: true });
export const setHourImportant = (dev, hs, v) => setDoc(dref(dev, "hours", String(hs)), { important: v }, { merge: true });
export const setDayImportant = (dev, day, v) => setDoc(dref(dev, "flags", "day_" + day), { important: v, day }, { merge: true });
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
export const setCallImportant = (dev, kind, id, v) => setDoc(dref(dev, kind === "app" ? "appCalls" : "callLogs", id), { important: v }, { merge: true });

// ===================== chats =====================
/** Same id encoding as the old dashboard: every non-alphanumeric char -> _<code>_ . */
export const chatFlagId = (key) => "c" + Array.from(String(key)).map((ch) => /[a-zA-Z0-9]/.test(ch) ? ch : "_" + ch.charCodeAt(0) + "_").join("");
export async function loadChatFlags(dev) {
  const s = await getDocs(query(sub(dev, "chatFlags"), where("important", "==", true)));
  return new Set(s.docs.map((d) => d.data().key).filter(Boolean));
}
export const setChatImportant = (dev, g, v) => setDoc(dref(dev, "chatFlags", chatFlagId(g.key)),
  v ? { important: true, key: g.key, conv: g.name || "", app: g.app || "", time: g.last || Date.now() } : { important: false }, { merge: true });

/** Bin every message of these chats; their photos are removed for good (frees storage). */
export async function deleteChats(dev, groups) {
  const entries = [], imgs = [];
  groups.forEach((g) => g.msgs.forEach((m) => {
    entries.push({ coll: "notifications", id: m.id, data: m, kind: "notif", label: g.name || m.app || "Chat",
      sub: m.text ? String(m.text).slice(0, 40) : (m.app || "") });
    if (m.img) imgs.push(m.img);
  }));
  await binAndDelete(dev, entries);
  for (const part of chunk(imgs, 300)) { const b = writeBatch(db); part.forEach((id) => b.delete(dref(dev, "notifImages", id))); try { await b.commit(); } catch (e) {} }
  return entries.length;
}
export { notifConv };

// ===================== audio / video =====================
/** Ask the phone to upload a failed file again (same flags as the old dashboard). */
export const retryMedia = (dev, id) => setDoc(dref(dev, "media", id), { retryRequested: true, uploadStatus: "pending", nextRetry: 0, retryCount: 0 }, { merge: true });
/** Permanently remove an uploaded file (its base64 chunks first, then the doc). The original stays
 *  on the phone. If it was a Cloudinary file, queue its asset in cldTrash (as a VIDEO resource —
 *  audio is stored as video on Cloudinary) so the maintenance job deletes it from the CDN too. */
export async function deleteMedia(dev, id) {
  let cldId = null;
  try { const d = await getDoc(dref(dev, "media", id)); if (d.exists()) cldId = d.data().cldId || null; } catch (e) {}
  const parts = await getDocs(sub(dev, "media/" + id + "/parts"));
  for (const part of chunk(parts.docs, 300)) { const b = writeBatch(db); part.forEach((d) => b.delete(d.ref)); await b.commit(); }
  const b = writeBatch(db); b.delete(dref(dev, "media", id)); await b.commit();
  if (cldId) { try { await setDoc(doc(sub(dev, "cldTrash")), { vids: [cldId], at: Date.now() }); } catch (e) {} }
}

/** Permanently delete event docs (links/text/taps) by id — used by the "clean up noise" tool. */
export async function purgeEvents(dev, ids) {
  for (const part of chunk(ids, 300)) { const b = writeBatch(db); part.forEach((id) => b.delete(dref(dev, "events", id))); await b.commit(); }
}

// ===================== phone commands / settings =====================
export const sendCommand = (dev, cmd) => setDoc(doc(sub(dev, "commands")), { ...cmd, done: false, ts: Date.now() });
export const setDeviceFields = (dev, fields) => setDoc(dref(dev), fields, { merge: true });

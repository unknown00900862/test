// Part B: days moved to the parent's Google Drive by the daily archive job (archive/archive_job.py).
// Index: devices/{dev}/flags/archive_index  { clientId, d_YYYY_MM_DD: {fileId, name, bytes, counts, at} }
// A day file is a zip: manifest.json + data/{screens,events,notifications,locations,activity}.json
// + img/<shotId>.webp + nimg/<id>.webp. Opening a day downloads it from Drive with the parent's own
// Google sign-in (scope drive.file = only the archive's own files), keeps a copy in the browser
// cache (so re-opening is instant and offline), and returns rows shaped like the live data.
import { db, doc, getDoc } from "./fb.js";
import { expandShot } from "./shotstore.js";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
let gisP = null, tokenClient = null, token = null, tokenExp = 0;
const mem = new Map();

export async function archiveIndex(dev) {
  const d = await getDoc(doc(db, "devices", dev, "flags", "archive_index")).catch(() => null);
  const data = d && d.exists() ? d.data() : {};
  const days = Object.entries(data).filter(([k]) => k.startsWith("d_")).map(([k, v]) => ({ day: k.slice(2).replace(/_/g, "-"), ...v }))
    .sort((a, b) => (a.day < b.day ? 1 : -1));
  return { clientId: data.clientId || "", days };
}
export async function isArchivedDay(dev, day) {
  const { days } = await archiveIndex(dev);
  return days.find((d) => d.day === day) || null;
}

const loadGis = () => gisP || (gisP = new Promise((res, rej) => {
  const s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client"; s.async = true;
  s.onload = res; s.onerror = () => { gisP = null; rej(new Error("Google sign-in failed to load")); };
  document.head.appendChild(s);
}));
let jszipP = null;
const loadJSZip = () => jszipP || (jszipP = new Promise((res, rej) => {
  const s = document.createElement("script"); s.src = "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js";
  s.onload = res; s.onerror = () => { jszipP = null; rej(new Error("ZIP library failed to load")); }; document.head.appendChild(s);
}));

/** Google access token for Drive (asks the parent to sign in the first time in this browser session). */
export async function driveToken(clientId, interactive = true) {
  if (token && Date.now() < tokenExp - 60000) return token;
  const saved = JSON.parse(sessionStorage.getItem("fsl_drive_tok") || "null");
  if (saved && Date.now() < saved.exp - 60000) { token = saved.t; tokenExp = saved.exp; return token; }
  if (!interactive) return null;
  if (!clientId) throw new Error("The archive job hasn't run yet (no Google client id saved).");
  await loadGis();
  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId, scope: SCOPE, prompt: "",
      callback: (r) => {
        if (r.error) { reject(new Error("Google sign-in: " + r.error)); return; }
        token = r.access_token; tokenExp = Date.now() + (r.expires_in || 3600) * 1000;
        sessionStorage.setItem("fsl_drive_tok", JSON.stringify({ t: token, exp: tokenExp }));
        resolve(token);
      },
      error_callback: (e) => reject(new Error("Google sign-in was closed")),
    });
    tokenClient.requestAccessToken();
  });
}

/** Download (or take from the browser cache) one archived day and unpack it. */
export async function openArchivedDay(dev, entry, clientId, onProgress = () => {}) {
  const key = dev + ":" + entry.fileId;
  if (mem.has(key)) return mem.get(key);
  let blob = null;
  const cache = "caches" in window ? await caches.open("fs-archive").catch(() => null) : null;
  const ckey = "https://archive.local/" + entry.fileId;
  if (cache) { const hit = await cache.match(ckey); if (hit) blob = await hit.blob(); }
  if (!blob) {
    onProgress("Signing in to Google Drive…");
    const t = await driveToken(clientId);
    onProgress("Downloading " + (entry.bytes ? (entry.bytes / 1048576).toFixed(1) + " MB" : "the day") + " from Google Drive…");
    const r = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(entry.fileId) + "?alt=media", { headers: { Authorization: "Bearer " + t } });
    if (r.status === 401) { sessionStorage.removeItem("fsl_drive_tok"); token = null; throw new Error("Google sign-in expired — tap again."); }
    if (!r.ok) throw new Error("Google Drive: " + r.status + " " + (await r.text()).slice(0, 120));
    blob = await r.blob();
    if (cache) cache.put(ckey, new Response(blob)).catch(() => {});
  }
  onProgress("Opening the archive…");
  await loadJSZip();
  const zip = await window.JSZip.loadAsync(blob);
  const read = async (p) => { const f = zip.file(p); return f ? JSON.parse(await f.async("string")) : []; };
  const manifest = zip.file("manifest.json") ? JSON.parse(await zip.file("manifest.json").async("string")) : {};
  let [screens, events, notifications, locations, activity] = await Promise.all(["screens", "events", "notifications", "locations", "activity"].map((c) => read("data/" + c + ".json")));
  const url = async (p) => { const f = p && zip.file(p); return f ? URL.createObjectURL(await f.async("blob")) : ""; };
  screens = screens.flatMap(expandShot);   // app v1.50+ bundles -> one row per screenshot
  for (const s of screens) s._blob = await url(s._file);
  for (const n of notifications) { if (n._imgFile) n._imgUrl = await url(n._imgFile); if (n._iconFile) n._iconUrl = await url(n._iconFile); }
  const out = { manifest, screens: screens.sort((a, b) => (a.time || 0) - (b.time || 0)), events, notifications, locations, activity, blob };
  mem.set(key, out);
  return out;
}

export function forgetDrive() { sessionStorage.removeItem("fsl_drive_tok"); token = null; }

/** For a picked date range: a banner linking to the archived day, or "" (cheap: 1 small read, cached). */
const idxCache = new Map();
export async function archiveBanner(dev, range) {
  if (!range) return "";
  const d = new Date(range.from), day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  let idx = idxCache.get(dev);
  if (!idx || Date.now() - idx.at > 300000) { idx = { at: Date.now(), v: await archiveIndex(dev).catch(() => ({ days: [] })) }; idxCache.set(dev, idx); }
  if (!idx.v.days.some((x) => x.day === day)) return "";
  return '<div class="card archived-banner">🗄️ This day was moved to your Google Drive archive. <button class="small primary" data-archive-day="' + day + '">Open it from the archive</button></div>';
}

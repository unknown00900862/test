// "Links & text" — the accessibility text capture written by the app to devices/{id}/events.
// Three kinds: link (a URL opened/tapped), message (a chat line read off the screen, survives
// deletion), tap (a button/link label that was pressed). All captured on-device; emojis kept.
import { db, sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, appEmoji, APP_NAMES, fmtTimeSec, fmtDay, dayKey, loading, empty, errorBox,
  toast, confirmBox, isTrackedApp, dateFilter, rangeKey } from "../util.js";
import { icon } from "../icons.js";
import { openDetail } from "../detail.js";
import { purgeEvents } from "../actions.js";

const CHUNK = 200;
const TYPES = [["all", "All"], ["link", "🔗 Links"], ["message", "💬 Messages"], ["tap", "👆 Taps"]];
let S = null;

export async function mount(view, ctx) {
  S = { ctx, type: "all", q: "", app: "", date: { k: "all" }, range: null, el: null };
  S.el = h('<div><div class="page-h"><h2>Links &amp; text</h2><span class="sp"></span>' +
    TYPES.map(([k, l]) => '<span class="chip' + (k === "all" ? " on" : "") + '" data-type="' + k + '">' + l + "</span>").join("") +
    '<button class="small ghost" id="evClean" title="Remove system-app noise">🧹 Clean up</button>' +
    '<button class="small ghost" id="evRefresh" title="Reload">' + icon("refresh", 16) + "</button></div>" +
    '<div class="filters"><input type="search" id="evSearch" placeholder="Search links or text">' +
    '<div class="chips" id="evDates"></div><div class="chips" id="evApps"></div></div>' +
    '<div id="evBody">' + loading("Loading…") + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  dateFilter($("#evDates", S.el), S.date, async (r) => {
    S.range = r; $("#evBody", S.el).innerHTML = loading("Loading…");
    try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
    render();
  });
  $("#evRefresh", S.el).onclick = async () => {
    [...S.ctx.cache.keys()].filter((k) => k.startsWith("events")).forEach((k) => S.ctx.cache.delete(k));
    $("#evBody", S.el).innerHTML = loading("Loading…");
    try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
    render();
  };
  $("#evClean", S.el).onclick = cleanupNoise;
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-type]"); if (!c) return;
    S.type = c.dataset.type;
    S.el.querySelectorAll("[data-type]").forEach((x) => x.classList.toggle("on", x === c));
    render();
  };
  $("#evApps", S.el).onclick = (e) => { const c = e.target.closest("[data-app]"); if (c) { S.app = c.dataset.app; render(); } };
  let t = null;
  $("#evSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); render(); }, 200); };

  try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
  render();
}

const dataKey = () => "events:" + rangeKey(S.range);
const dataSrc = () => S.ctx.cache.get(dataKey());

async function ensureData() {
  if (dataSrc()) return;
  const data = { docs: [], cursor: null, all: false };
  if (!S.range) { await loadChunk(data); }
  else {
    let cur = null;
    for (let i = 0; i < 10; i++) {
      let q = query(sub(S.ctx.dev, "events"), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(500));
      if (cur) q = query(q, startAfter(cur));
      const snap = await getDocs(q);
      snap.docs.forEach((d) => data.docs.push({ id: d.id, ...d.data() }));
      if (snap.size < 500) break;
      cur = snap.docs[snap.docs.length - 1];
    }
    data.all = true;
  }
  S.ctx.cache.set(dataKey(), data);
}

async function loadChunk(data) {
  let q = query(sub(S.ctx.dev, "events"), orderBy("time", "desc"), limit(CHUNK));
  if (data.cursor) q = query(q, startAfter(data.cursor));
  const snap = await getDocs(q);
  snap.docs.forEach((d) => data.docs.push({ id: d.id, ...d.data() }));
  data.cursor = snap.docs[snap.docs.length - 1] || data.cursor;
  data.all = snap.size < CHUNK;
}

const appName = (pkg) => APP_NAMES[pkg] || pkg || "Other";

function filtered() {
  let docs = (dataSrc() || { docs: [] }).docs.filter((d) => isTrackedApp(d.pkg));   // social apps + browsers only
  if (S.type !== "all") docs = docs.filter((d) => d.type === S.type);
  if (S.app) docs = docs.filter((d) => appName(d.pkg) === S.app);
  if (S.q) docs = docs.filter((d) => String(d.text || "").toLowerCase().includes(S.q) || String(d.url || "").toLowerCase().includes(S.q));
  return docs;   // already newest-first from the query
}

function renderAppChips(docs) {
  const counts = new Map();
  docs.forEach((d) => { const a = appName(d.pkg); counts.set(a, (counts.get(a) || 0) + 1); });
  const apps = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (S.app && !counts.has(S.app)) S.app = "";
  $("#evApps", S.el).innerHTML = apps.length < 2 ? "" :
    '<span class="chip' + (!S.app ? " on" : "") + '" data-app="">All apps <span class="n">' + docs.length + "</span></span>" +
    apps.map(([a, n]) => { const d = docs.find((x) => appName(x.pkg) === a);
      return '<span class="chip' + (S.app === a ? " on" : "") + '" data-app="' + esc(a) + '">' + appEmoji(d.pkg) + " " + esc(a) + ' <span class="n">' + n + "</span></span>"; }).join("");
}

function rowHtml(d) {
  const icn = d.type === "link" ? "🔗" : d.type === "tap" ? "👆" : "💬";
  let main;
  if (d.type === "link" && d.url) {
    const u = esc(d.url), safe = /^https?:\/\//i.test(d.url) ? u : "https://" + u;
    main = '<a class="ev-url" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">' + u + "</a>" +
      '<button class="ev-copy" data-copy="' + u + '" title="Copy link">' + icon("copy", 14) + "</button>";
  } else {
    main = '<span class="ev-txt">' + esc(d.text || "") + "</span>";
  }
  return '<div class="ev-row tap" data-id="' + esc(d.id) + '"><span class="ev-ic">' + icn + '</span><div class="grow"><div class="ev-main">' + main + "</div>" +
    '<div class="ev-meta muted small">' + appEmoji(d.pkg) + " " + esc(appName(d.pkg)) +
    (d.conv ? " · 👤 " + esc(d.conv) : "") +
    (d.category && d.category !== "other" ? " · " + esc(d.category) : "") + " · " + esc(fmtTimeSec(d.time || 0)) +
    ' · <span class="ev-info">ℹ️ details</span></div></div></div>';
}

function render() {
  const body = $("#evBody", S.el), data = dataSrc() || { docs: [], all: true };
  const docs = filtered();
  S.docs = docs;
  renderAppChips(docs);
  if (!docs.length) {
    body.innerHTML = empty("🔗", S.q ? "Nothing matches your search." :
      S.range ? "No links or text captured on this day." :
      "No links or text captured yet. The app needs v1.16+ with text capture enabled.");
    return;
  }
  let html = '<div class="card ev-list">', lastDay = "";
  for (const d of docs) {
    const dk = dayKey(d.time || 0);
    if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(d.time || 0)) + "</div>"; lastDay = dk; }
    html += rowHtml(d);
  }
  html += "</div>";
  if (!S.range && !data.all) html += '<button class="more" id="evOlder">Load older</button>';
  body.innerHTML = html;
  const list = $(".ev-list", S.el);
  list.onclick = async (e) => {
    const cp = e.target.closest("[data-copy]");
    if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast("Link copied"); } catch (err) { toast("Couldn't copy"); } return; }
    if (e.target.closest("a.ev-url")) return;   // let the link open normally
    const row = e.target.closest(".ev-row[data-id]"); if (!row) return;
    const d = (S.docs || []).find((x) => x.id === row.dataset.id); if (!d) return;
    openDetail(S.ctx, { kind: d.type === "link" ? "link" : "text", time: d.time, pkg: d.pkg,
      app: APP_NAMES[d.pkg] || d.pkg, text: d.text, url: d.url, category: d.category, conv: d.conv, id: d.id });
  };
  const older = $("#evOlder", S.el);
  if (older) older.onclick = async () => {
    older.disabled = true; older.textContent = "Loading…";
    try { await loadChunk(data); } catch (err) { toast("Couldn't load more"); }
    render();
  };
}

// Scan the events collection and permanently delete captures from non-social/non-browser apps
// (system UI, launcher, keyboard, clock…) to free space. Capped so it never runs the read quota dry.
async function cleanupNoise() {
  const btn = $("#evClean", S.el); if (!btn || btn.disabled) return;
  btn.disabled = true; btn.textContent = "Scanning…";
  const victims = []; let cur = null, scanned = 0;
  try {
    for (;;) {
      let q = query(sub(S.ctx.dev, "events"), orderBy("time", "desc"), limit(500));
      if (cur) q = query(q, startAfter(cur));
      const snap = await getDocs(q);
      snap.docs.forEach((d) => { scanned++; if (!isTrackedApp(d.data().pkg)) victims.push(d.id); });
      if (snap.size < 500 || scanned >= 10000) break;
      cur = snap.docs[snap.docs.length - 1];
    }
  } catch (e) { toast("Scan failed: " + e.message); btn.disabled = false; btn.textContent = "🧹 Clean up"; return; }
  if (!victims.length) { toast("Nothing to clean — all captures are from social apps or browsers."); btn.disabled = false; btn.textContent = "🧹 Clean up"; return; }
  if (!(await confirmBox({ title: "Delete " + victims.length + " system-app entr" + (victims.length === 1 ? "y" : "ies") + "?",
    message: "Taps and text from system UI, launcher, keyboard, clock and the like — not social apps or browsers. Permanently removed to free space." + (scanned >= 10000 ? " (Checked the newest 10,000; run again for older ones.)" : ""), okText: "Delete" }))) {
    btn.disabled = false; btn.textContent = "🧹 Clean up"; return;
  }
  btn.textContent = "Deleting…";
  try { await purgeEvents(S.ctx.dev, victims); toast("Removed " + victims.length + " noise entr" + (victims.length === 1 ? "y" : "ies")); }
  catch (e) { toast("Delete failed: " + e.message); }
  [...S.ctx.cache.keys()].filter((k) => k.startsWith("events")).forEach((k) => S.ctx.cache.delete(k));
  $("#evBody", S.el).innerHTML = loading("Loading…");
  try { await ensureData(); } catch (e) {}
  btn.disabled = false; btn.textContent = "🧹 Clean up"; render();
}

export function unmount() { document.querySelectorAll(".modal, .lb").forEach((x) => x.remove()); S = null; }

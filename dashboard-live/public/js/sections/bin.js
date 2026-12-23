// Recycle bin — deleted items from every section, kept 7 days then purged.
// Laid out like the Screenshots page: pick a section, then navigate day (and, for screenshots,
// hour) folders. Multi-select items OR whole day/hour folders to Restore, Delete forever, or
// Mark important (which restores the item AND protects it). Screenshots open in a full image viewer.
import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, getCountFromServer } from "../fb.js";
import { $, esc, h, thumbSrc, fullSrc, fmtDateTime, fmtTimeSec, fmtDay, fmtBytes, dayKey, timeAgo,
  b64ToBytes, cldMediaLow, cldMediaOrig, loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, busy } from "../util.js";
import { restoreBin, restoreImportant, purgeBin } from "../actions.js";
import { icon } from "../icons.js";

const PAGE = 120, TTL = 7 * 86400000;
// [kind, label, emoji]. Screenshots get hour sub-folders; everything else is day-only.
const SECTIONS = [
  ["screenshot", "Screenshots", "🖼️"], ["link", "Links & text", "🔗"], ["audio", "Audio", "🎧"], ["video", "Video", "🎬"],
  ["notif", "Chats", "💬"], ["call", "Calls", "📞"], ["appCall", "App calls", "📱"], ["other", "Other", "📦"],
];
const SECTION_KEYS = new Set(SECTIONS.map(([k]) => k));
const cbx = (on) => '<span class="cbx' + (on ? " on" : "") + '">' + (on ? icon("check", 11) : "") + "</span>";
const starIc = (on) => icon("star", 20, on ? "fill" : "");
let S = null;

const kindOf = (b) => (SECTION_KEYS.has(b.kind) ? b.kind : "other");
const itemTime = (b) => (b.data && b.data.time) || b.deletedAt || 0;
const hourStartOf = (t) => { const d = new Date(t || 0); d.setMinutes(0, 0, 0); return d.getTime(); };
const hourLabel = (hs) => new Date(hs).toLocaleTimeString([], { hour: "numeric" });

export async function mount(view, ctx) {
  S = { ctx, section: "screenshot", items: [], cursor: null, more: false, counts: {}, dayKey: null, hour: null,
    sel: { mode: null, set: new Set() }, el: null };
  S.el = h('<div><div class="page-h"><h2>Recycle bin</h2><span class="muted small" id="bnCount"></span><span class="sp"></span>' +
    '<button class="small" id="bnSelect">' + icon("select", 16) + "Select</button>" +
    '<button class="small ghost" id="bnRefresh" title="Reload">' + icon("refresh", 16) + "</button>" +
    '<button class="small danger" id="bnEmpty">Empty bin</button></div>' +
    '<p class="muted small" style="margin:-6px 0 12px">Deleted items stay here for 7 days, then are removed for good. Restore puts them back where they were; Mark important restores and protects them.</p>' +
    '<div class="chips" id="bnSections" style="margin-bottom:10px"></div>' +
    '<div class="chips hidden" id="bnSelModes" style="margin-bottom:10px">' +
    '<span class="chip" data-sm="items">' + icon("image", 15) + ' Items</span><span class="chip" data-sm="days">' + icon("calendar", 15) + ' Day folders</span>' +
    '<span class="chip" data-sm="hours" id="bnHourMode">' + icon("clock", 15) + " Hour folders</span></div>" +
    '<div class="chips days" id="bnDays"></div><div class="folder-acts" id="bnDayActs"></div>' +
    '<div class="hours" id="bnHours"></div><div class="folder-acts" id="bnHourActs"></div>' +
    '<div id="bnBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  $("#bnSections", S.el).onclick = (e) => { const c = e.target.closest("[data-k]"); if (c) selectSection(c.dataset.k); };
  $("#bnSelModes", S.el).onclick = (e) => { const c = e.target.closest("[data-sm]"); if (c && !c.classList.contains("off")) setSelMode(c.dataset.sm); };
  $("#bnSelect", S.el).onclick = () => setSelMode(S.sel.mode ? null : "items");
  $("#bnRefresh", S.el).onclick = () => reload();
  $("#bnEmpty", S.el).onclick = emptyBin;

  const mine = S;
  // Auto-purge anything older than 7 days when the bin is opened (same as the old dashboard).
  try {
    const old = await getDocs(query(sub(ctx.dev, "recycleBin"), where("deletedAt", "<", Date.now() - TTL), limit(300)));
    if (!old.empty) await purgeBin(ctx.dev, old.docs.map((d) => ({ id: d.id, ...d.data() })));
  } catch (e) {}
  if (S !== mine) return;
  await reload();
}

async function reload() {
  const mine = S;
  S.items = []; S.cursor = null; S.more = false;
  $("#bnBody", S.el).innerHTML = loading();
  try { await loadPage(); } catch (e) { if (S === mine) $("#bnBody", S.el).innerHTML = errorBox(e); return; }
  if (S !== mine) return;
  await loadCounts();
  if (S !== mine) return;
  // Default to the first section that actually has something.
  if (!(S.counts[S.section] > 0) && !S.items.some((b) => kindOf(b) === S.section)) {
    const first = SECTIONS.find(([k]) => S.counts[k] > 0 || S.items.some((b) => kindOf(b) === k));
    if (first) S.section = first[0];
  }
  renderSections();
  selectSection(S.section, true);
}

async function loadPage() {
  let q = query(sub(S.ctx.dev, "recycleBin"), orderBy("deletedAt", "desc"), limit(PAGE));
  if (S.cursor) q = query(q, startAfter(S.cursor));
  const snap = await getDocs(q);
  S.items = S.items.concat(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  S.cursor = snap.docs[snap.docs.length - 1] || S.cursor;
  S.more = snap.size === PAGE;
}

// True per-section totals via a cheap aggregation (no image data read). "other" can't be counted
// server-side (it's "any unknown kind"), so it falls back to the loaded count.
async function loadCounts() {
  const dev = S.ctx.dev, mine = S;
  await Promise.all(SECTIONS.filter(([k]) => k !== "other").map(async ([k]) => {
    try { const n = (await getCountFromServer(query(sub(dev, "recycleBin"), where("kind", "==", k)))).data().count; if (S === mine) S.counts[k] = n; }
    catch (e) {}
  }));
}

function sectionItems(k) { return S.items.filter((b) => kindOf(b) === (k || S.section)); }
function sectionCount(k) {
  const loaded = sectionItems(k).length;
  if (k === "other") return loaded;
  const c = S.counts[k];
  return c == null ? (loaded + (S.more ? "+" : "")) : c;
}

// ---------- sections ----------
function renderSections() {
  const total = S.items.length + (S.more ? "+" : "");
  $("#bnCount", S.el).textContent = total + " loaded";
  $("#bnSections", S.el).innerHTML = SECTIONS.filter(([k]) => sectionItems(k).length || S.counts[k] > 0 || k === S.section)
    .map(([k, l, ic]) => '<span class="chip' + (S.section === k ? " on" : "") + '" data-k="' + k + '">' + ic + " " + esc(l) +
      ' <span class="n">' + sectionCount(k) + "</span></span>").join("") || '<span class="muted small">Bin is empty.</span>';
}

function selectSection(k, keep) {
  S.section = k;
  if (!keep) { S.dayKey = null; S.hour = null; S.sel.set.clear(); }
  $("#bnHourMode", S.el).classList.toggle("off", k !== "screenshot");
  if (k !== "screenshot" && S.sel.mode === "hours") S.sel.mode = "items";
  renderSections();
  S.days = buildDays(sectionItems(k));
  if (!S.days.length) { $("#bnDays", S.el).innerHTML = ""; $("#bnHours", S.el).innerHTML = ""; $("#bnDayActs", S.el).innerHTML = ""; $("#bnHourActs", S.el).innerHTML = ""; renderBody(); paintBar(); return; }
  if (!S.days.some((d) => d.key === S.dayKey)) S.dayKey = S.days[0].key;
  renderDays();
  selectDay(S.dayKey, true);
  paintBar();
}

// ---------- folders ----------
function buildDays(items) {
  const m = new Map();
  for (const b of items) {
    const t = itemTime(b), k = dayKey(t);
    if (!m.has(k)) m.set(k, { key: k, start: t, items: [] });
    const g = m.get(k); g.items.push(b); if (t < g.start) g.start = t;
  }
  const out = [...m.values()].sort((a, b) => b.start - a.start);
  out.forEach((g) => g.items.sort((a, b) => itemTime(b) - itemTime(a)));
  return out;
}
function buildHours(day) {
  const m = new Map();
  for (const b of day.items) { const hs = hourStartOf(itemTime(b)); if (!m.has(hs)) m.set(hs, { hourStart: hs, items: [] }); m.get(hs).items.push(b); }
  return [...m.values()].sort((a, b) => b.hourStart - a.hourStart);
}

function renderDays() {
  const box = $("#bnDays", S.el), sm = S.sel.mode;
  box.innerHTML = (S.days || []).map((d) => '<span class="chip' + (d.key === S.dayKey ? " on" : "") + (sm === "days" && S.sel.set.has("day:" + d.key) ? " sel" : "") +
    '" data-day="' + esc(d.key) + '">' + (sm === "days" ? cbx(S.sel.set.has("day:" + d.key)) : "") + esc(fmtDay(d.start)) + ' <span class="n">' + d.items.length + "</span></span>").join("") +
    (S.more && !sm ? '<span class="chip" data-more="1">⋯ Load older</span>' : "");
  box.onclick = async (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    if (c.dataset.more) { c.textContent = "Loading…"; try { await loadPage(); } catch (err) {} selectSection(S.section, true); return; }
    if (S.sel.mode === "days") { toggleSel("day:" + c.dataset.day); renderDays(); return; }
    S.dayKey = c.dataset.day; renderDays(); selectDay(S.dayKey);
  };
  renderDayActs();
}

function renderDayActs() {
  const d = (S.days || []).find((x) => x.key === S.dayKey), box = $("#bnDayActs", S.el);
  if (!d || S.sel.mode) { box.innerHTML = ""; return; }
  box.innerHTML = '<span class="muted small" style="align-self:center">' + esc(fmtDay(d.start)) + ":</span>" +
    '<button class="ghost" data-a="restore">' + icon("undo", 15) + " Restore date</button>" +
    '<button class="ghost" data-a="star">' + icon("star", 15) + " Mark date important</button>" +
    '<button class="ghost" data-a="del">' + icon("trash", 15) + " Delete entire date</button>";
  box.onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) dayAction(d, b.dataset.a); };
}

function selectDay(key, keep) {
  const day = (S.days || []).find((d) => d.key === key); if (!day) return;
  S.dayKey = key;
  if (S.section === "screenshot") {
    day.hours = buildHours(day);
    if (!keep || !day.hours.some((hx) => S.hour && hx.hourStart === S.hour.hourStart)) S.hour = day.hours[0] || null;
    renderHours(day);
  } else {
    S.hour = null; $("#bnHours", S.el).innerHTML = ""; $("#bnHourActs", S.el).innerHTML = "";
  }
  renderBody();
}

function renderHours(day) {
  const box = $("#bnHours", S.el), sm = S.sel.mode;
  box.innerHTML = (day.hours || []).map((x) => '<span class="chip' + (S.hour && S.hour.hourStart === x.hourStart ? " on" : "") +
    (sm === "hours" && S.sel.set.has("hour:" + x.hourStart) ? " sel" : "") + '" data-hs="' + x.hourStart + '">' +
    (sm === "hours" ? cbx(S.sel.set.has("hour:" + x.hourStart)) : "") + esc(hourLabel(x.hourStart)) + ' <span class="n">' + x.items.length + "</span></span>").join("");
  box.onclick = (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    if (S.sel.mode === "hours") { toggleSel("hour:" + c.dataset.hs); renderHours(day); return; }
    S.hour = day.hours.find((x) => String(x.hourStart) === c.dataset.hs); renderHours(day); renderBody();
  };
  renderHourActs();
}

function renderHourActs() {
  const x = S.hour, box = $("#bnHourActs", S.el);
  if (!x || S.sel.mode || S.section !== "screenshot") { box.innerHTML = ""; return; }
  box.innerHTML = '<span class="muted small" style="align-self:center">' + esc(hourLabel(x.hourStart)) + " folder:</span>" +
    '<button class="ghost" data-a="restore">' + icon("undo", 15) + " Restore</button>" +
    '<button class="ghost" data-a="star">' + icon("star", 15) + " Mark important</button>" +
    '<button class="ghost" data-a="del">' + icon("trash", 15) + " Delete</button>";
  box.onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) folderAction(x.items, b.dataset.a); };
}

// ---------- body ----------
function currentList() {
  const day = (S.days || []).find((d) => d.key === S.dayKey);
  if (!day) return [];
  if (S.section === "screenshot") return (S.hour && S.hour.items) || [];
  return day.items;
}

function renderBody() {
  const box = $("#bnBody", S.el), list = currentList(), selItems = S.sel.mode === "items";
  if (!S.days || !S.days.length) { box.innerHTML = empty("🗑️", "Nothing in this section."); return; }
  if (!list.length) { box.innerHTML = empty("🗑️", "Nothing here."); return; }

  if (S.section === "screenshot") {
    const grid = h('<div class="shots"></div>');
    list.forEach((b, i) => {
      const on = selItems && S.sel.set.has(b.id), d = b.data || {};
      const cell = h('<div class="shot' + (on ? " sel" : "") + '" data-i="' + i + '"><img alt="" loading="lazy" decoding="async">' +
        '<div class="cap"><span>' + esc(fmtTimeSec(itemTime(b))) + "</span></div>" + (selItems ? '<span class="pick">' + (on ? "✓" : "") + "</span>" : "") + "</div>");
      const img = cell.firstElementChild;
      img.onload = () => img.classList.add("ok");
      img.onerror = () => img.replaceWith(h('<div class="gone"><span>🗑️</span>Image not stored</div>'));
      const src = thumbSrc(d); if (src) img.src = src; else img.onerror();
      grid.appendChild(cell);
    });
    grid.onclick = (e) => { const c = e.target.closest(".shot"); if (!c) return; const b = list[+c.dataset.i];
      if (selItems) { toggle(b.id); renderBody(); } else openViewer(list, +c.dataset.i); };
    box.innerHTML = ""; box.appendChild(grid);
  } else {
    box.innerHTML = '<div class="card" id="bnRows">' + list.map((b, i) => rowHtml(b, i, selItems)).join("") + "</div>";
    const rows = $("#bnRows", S.el);
    rows.onclick = (e) => {
      const act = e.target.closest("[data-act]");
      const row = e.target.closest(".row[data-i]"); if (!row) return;
      const b = list[+row.dataset.i];
      if (selItems) { toggle(b.id); renderBody(); return; }
      if (act && (S.section === "audio" || S.section === "video")) mediaAction(row, b, act.dataset.act);
    };
  }
  paintBar();
}

function rowHtml(b, i, selItems) {
  const on = selItems && S.sel.set.has(b.id), d = b.data || {}, sec = S.section;
  let ic = "📦", t1 = esc(b.label || b.kind), t2 = "";
  if (sec === "link") { ic = d.type === "tap" ? "👆" : d.type === "message" ? "💬" : "🔗"; t1 = esc(d.url || d.text || b.label || "Link"); t2 = esc([d.conv, d.category && d.category !== "other" ? d.category : ""].filter(Boolean).join(" · ")); }
  else if (sec === "audio" || sec === "video") { ic = sec === "video" ? "🎬" : "🎧"; t1 = esc(d.fileName || b.label || b.origId); t2 = esc([d.app, fmtBytes(d.sizeBytes)].filter(Boolean).join(" · ")); }
  else if (sec === "notif") { ic = "💬"; t1 = esc(b.label || "Chat"); t2 = esc(b.sub || ""); }
  else if (sec === "call") { ic = "📞"; t2 = esc(b.sub || ""); }
  else if (sec === "appCall") { ic = "📱"; t2 = esc(b.sub || ""); }
  const meta = esc(fmtDateTime(itemTime(b)) + " · deleted " + timeAgo(b.deletedAt));
  const play = (sec === "audio" || sec === "video") && !selItems
    ? '<div class="r"><button class="small" data-act="play">▶ Play</button> <button class="small ghost" data-act="dl">⤓</button></div>' : "";
  return '<div class="row' + (on ? " sel" : "") + (selItems ? " tap" : "") + '" data-i="' + i + '">' +
    (selItems ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : '<span class="call-ic">' + ic + "</span>") +
    '<div class="grow"><div class="t1">' + t1 + "</div>" + (t2 ? '<div class="t2">' + t2 + "</div>" : "") +
    '<div class="t2 muted">' + meta + '</div><div class="player"></div></div>' + play + "</div>";
}

// ---------- media playback in the bin ----------
async function binBlob(b) {
  if (b._blob) return b._blob;
  const d = b.data || {};
  const snap = await getDocs(query(sub(S.ctx.dev, "media/" + b.origId + "/parts"), orderBy("i")));
  const bufs = snap.docs.map((x) => x.data().b64).filter(Boolean).map(b64ToBytes);
  const total = bufs.reduce((a, x) => a + x.length, 0), all = new Uint8Array(total);
  let off = 0; bufs.forEach((x) => { all.set(x, off); off += x.length; });
  if (!total) throw new Error("no data");
  b._blob = new Blob([all], { type: d.mime || (b.kind === "video" ? "video/mp4" : "audio/ogg") });
  return b._blob;
}
async function mediaAction(row, b, act) {
  const d = b.data || {}, media = { cldId: d.cldId, cldUrl: d.cldUrl, kind: b.kind, ext: d.ext };
  if (d.cldId) {
    if (act === "dl") { const a = document.createElement("a"); a.href = cldMediaOrig(media); a.download = d.fileName || ("media." + (d.ext || "bin")); a.target = "_blank"; a.click(); return; }
    const p = $(".player", row);
    p.innerHTML = b.kind === "video" ? '<video controls autoplay playsinline style="width:100%"></video>' : '<audio controls autoplay style="width:100%"></audio>';
    const el = p.firstElementChild; el.onerror = () => { el.onerror = null; el.src = cldMediaOrig(media); }; el.src = cldMediaLow(media); return;
  }
  const btn = row.querySelector('[data-act="' + act + '"]'); if (btn) { btn.disabled = true; }
  try {
    const blob = await binBlob(b), url = URL.createObjectURL(blob);
    if (act === "dl") { const a = document.createElement("a"); a.href = url; a.download = d.fileName || ("media." + (d.ext || "bin")); a.click(); }
    else { const p = $(".player", row); p.innerHTML = b.kind === "video" ? '<video controls autoplay playsinline style="width:100%"></video>' : '<audio controls autoplay style="width:100%"></audio>'; p.firstElementChild.src = url; }
  } catch (e) { toast("This file's data isn't stored anymore."); }
  if (btn) btn.disabled = false;
}

// ---------- selection ----------
function setSelMode(mode) {
  if (mode === "hours" && S.section !== "screenshot") mode = "items";
  S.sel = { mode, set: new Set() };
  $("#bnSelect", S.el).innerHTML = mode ? "Done" : icon("select", 16) + "Select";
  $("#bnSelModes", S.el).classList.toggle("hidden", !mode);
  S.el.querySelectorAll("[data-sm]").forEach((c) => c.classList.toggle("on", c.dataset.sm === mode));
  renderDays();
  const day = (S.days || []).find((d) => d.key === S.dayKey); if (day && S.section === "screenshot") renderHours(day);
  renderBody();
  paintBar();
}
function toggle(id) { if (S.sel.set.has(id)) S.sel.set.delete(id); else S.sel.set.add(id); paintBar(); }
function toggleSel(k) { if (S.sel.set.has(k)) S.sel.set.delete(k); else S.sel.set.add(k); paintBar(); }

// Resolve the current selection to actual bin docs.
function selectedItems() {
  const mode = S.sel.mode, picks = [];
  if (mode === "items") { const seen = S.sel.set; return sectionItems(S.section).filter((b) => seen.has(b.id)); }
  const seen = new Set();
  const add = (b) => { if (!seen.has(b.id)) { seen.add(b.id); picks.push(b); } };
  for (const key of S.sel.set) {
    if (mode === "days" && key.startsWith("day:")) { const d = (S.days || []).find((x) => x.key === key.slice(4)); if (d) d.items.forEach(add); }
    if (mode === "hours" && key.startsWith("hour:")) {
      const hs = +key.slice(5);
      (S.days || []).forEach((d) => (d.hours || buildHours(d)).forEach((hx) => { if (hx.hourStart === hs) hx.items.forEach(add); }));
    }
  }
  return picks;
}

function paintBar() {
  if (!S.sel.mode) { removeSelectBar(S.el); return; }
  const n = S.sel.set.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "restore", label: icon("undo", 15) + " Restore", disabled: !n },
      { key: "star", label: icon("star", 15, "fill") + " Mark important", disabled: !n }, { key: "purge", label: icon("trash", 15) + " Delete forever", cls: "danger", disabled: !n }],
    onAction: selAction,
  });
}

async function selAction(a) {
  const mode = S.sel.mode;
  if (a === "all") {
    if (mode === "items") { const all = sectionItems(S.section).map((b) => b.id); const allOn = all.length && all.every((id) => S.sel.set.has(id)); all.forEach((id) => allOn ? S.sel.set.delete(id) : S.sel.set.add(id)); renderBody(); }
    else if (mode === "days") { const all = (S.days || []).map((d) => "day:" + d.key); const allOn = all.length && all.every((k) => S.sel.set.has(k)); all.forEach((k) => allOn ? S.sel.set.delete(k) : S.sel.set.add(k)); renderDays(); }
    else { const day = (S.days || []).find((d) => d.key === S.dayKey); const all = (day && day.hours || []).map((x) => "hour:" + x.hourStart); const allOn = all.length && all.every((k) => S.sel.set.has(k)); all.forEach((k) => allOn ? S.sel.set.delete(k) : S.sel.set.add(k)); if (day) renderHours(day); }
    paintBar(); return;
  }
  const items = selectedItems();
  if (!items.length) { toast("Nothing selected."); return; }
  await runAction(a, items);
  setSelMode(null);
}

// ---------- folder (single day/hour) actions ----------
async function dayAction(d, a) { await folderAction(d.items, a, fmtDay(d.start)); }
async function folderAction(items, a, label) {
  if (!items.length) { toast("This folder is empty."); return; }
  await runAction(a, items, label);
  selectSection(S.section, true);
}

async function runAction(a, items, label) {
  const word = a === "restore" ? "Restore" : a === "star" ? "Mark important" : "Delete forever";
  if (a === "purge" && !(await confirmBox({ title: "Delete " + items.length + " item" + (items.length === 1 ? "" : "s") + (label ? " from " + label : "") + " forever?",
    message: "This permanently removes them — they can't be recovered.", okText: "Delete forever" }))) return;
  const bar = S.el.querySelector(".selbar"); if (bar) bar.innerHTML = '<span class="spin"></span> Working…';
  busy(true, a === "purge" ? "Deleting…" : a === "restore" ? "Restoring…" : "Restoring…");
  try {
    if (a === "restore") await restoreBin(S.ctx.dev, items);
    else if (a === "star") await restoreImportant(S.ctx.dev, items);
    else await purgeBin(S.ctx.dev, items);
    // Drop acted items locally and adjust counts/caches so the view updates without a re-read.
    const ids = new Set(items.map((b) => b.id));
    S.items = S.items.filter((b) => !ids.has(b.id));
    if (S.counts[S.section] != null) S.counts[S.section] = Math.max(0, S.counts[S.section] - items.length);
    [...S.ctx.cache.keys()].filter((k) => /^(hours|shots:|cnt:|ov_counts|dayflags|notifs|calls:|media|events)/.test(k)).forEach((k) => S.ctx.cache.delete(k));
    toast((a === "restore" ? "Restored " : a === "star" ? "Restored & marked important " : "Deleted ") + items.length + (a === "purge" ? " forever" : ""));
  } catch (e) { toast(word + " failed: " + e.message); }
  finally { busy(false); }
}

// ---------- full image viewer (screenshots) ----------
async function fullFor(b) {
  if (b._full) return b._full;
  const d = b.data || {};
  let src = fullSrc(d);
  if (!src && b.fullId) {
    try { const doc2 = await getDoc(doc(db, "devices", S.ctx.dev, "screenFull", b.fullId)); if (doc2.exists() && doc2.data().image) src = "data:image/" + (doc2.data().fmt || "webp") + ";base64," + doc2.data().image; } catch (e) {}
  }
  b._full = src || thumbSrc(d);
  return b._full;
}

function openViewer(list, i) {
  const lb = h('<div class="lb"><span class="spin"></span><img alt=""><button class="lb-btn x" title="Close">' + icon("x", 20) + "</button>" +
    '<button class="lb-btn dl" title="Download">' + icon("download", 20) + '</button><button class="lb-btn restore" title="Restore">' + icon("undo", 20) + "</button>" +
    '<button class="lb-btn imp" title="Restore & mark important">' + starIc(false) + '</button><button class="lb-btn del" title="Delete forever">' + icon("trash", 20) + "</button>" +
    '<button class="lb-btn prev" title="Previous">' + icon("left", 22) + '</button><button class="lb-btn next" title="Next">' + icon("right", 22) + '</button><div class="info"></div></div>');
  document.body.appendChild(lb);
  const img = $("img", lb), info = $(".info", lb), spin = $(".spin", lb);
  img.onerror = () => { spin.style.display = "none"; img.removeAttribute("src"); info.textContent = "This image is not stored · " + info.textContent; };
  let cur = i;
  async function show(n) {
    if (n < 0 || n >= list.length) return;
    cur = n; const b = list[n], d = b.data || {};
    img.style.opacity = ".35"; spin.style.display = "";
    info.textContent = fmtDateTime(itemTime(b)) + " · " + (n + 1) + " / " + list.length + " · deleted " + timeAgo(b.deletedAt) + (d.pkg ? " · " + d.pkg : "");
    $(".prev", lb).style.visibility = n > 0 ? "" : "hidden";
    $(".next", lb).style.visibility = n < list.length - 1 ? "" : "hidden";
    img.src = thumbSrc(d) || "";
    const src = await fullFor(b); if (cur !== n) return;
    if (src) img.src = src; img.style.opacity = "1"; spin.style.display = "none";
  }
  function close() { document.removeEventListener("keydown", key); lb.remove(); selectSection(S.section, true); }
  function key(e) { if (e.key === "Escape") close(); else if (e.key === "ArrowLeft") show(cur - 1); else if (e.key === "ArrowRight") show(cur + 1); }
  async function act(a) {
    const b = list[cur];
    if (a === "purge" && !(await confirmBox({ title: "Delete this screenshot forever?", message: "It can't be recovered.", okText: "Delete forever" }))) return;
    busy(true, a === "purge" ? "Deleting…" : "Restoring…");
    try {
      if (a === "restore") await restoreBin(S.ctx.dev, [b]);
      else if (a === "star") await restoreImportant(S.ctx.dev, [b]);
      else await purgeBin(S.ctx.dev, [b]);
      S.items = S.items.filter((x) => x.id !== b.id);
      if (S.counts.screenshot != null) S.counts.screenshot = Math.max(0, S.counts.screenshot - 1);
      [...S.ctx.cache.keys()].filter((k) => /^(hours|shots:|cnt:|dayflags)/.test(k)).forEach((k) => S.ctx.cache.delete(k));
      list.splice(cur, 1);
      toast(a === "restore" ? "Restored" : a === "star" ? "Restored & marked important" : "Deleted forever");
      if (!list.length) close(); else show(Math.min(cur, list.length - 1));
    } catch (e) { toast("Failed: " + e.message); } finally { busy(false); }
  }
  document.addEventListener("keydown", key);
  $(".x", lb).onclick = close;
  $(".prev", lb).onclick = () => show(cur - 1);
  $(".next", lb).onclick = () => show(cur + 1);
  $(".restore", lb).onclick = () => act("restore");
  $(".imp", lb).onclick = () => act("star");
  $(".del", lb).onclick = () => act("purge");
  $(".dl", lb).onclick = async () => {
    const b = list[cur], src = await fullFor(b);
    try { const blob = await (await fetch(src)).blob(); const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
      a.download = "screenshot_" + new Date(itemTime(b)).toISOString().replace(/[:.]/g, "-") + ".jpg"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
    catch (e) { window.open(src, "_blank"); }
  };
  lb.addEventListener("click", (e) => { if (e.target === lb) close(); });
  let x0 = null;
  lb.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  lb.addEventListener("touchend", (e) => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) show(cur + (dx < 0 ? 1 : -1)); x0 = null; });
  show(i);
}

async function emptyBin() {
  if (!(await confirmBox({ title: "Empty the recycle bin?", message: "Everything in the bin is deleted for good. This cannot be undone.", okText: "Empty bin" }))) return;
  const btn = $("#bnEmpty", S.el); btn.disabled = true; btn.textContent = "Emptying…";
  busy(true, "Emptying…");
  // Walk the bin ONCE with a cursor. (Before, it re-queried from the start after every batch; when
  // the server hadn't confirmed the deletes yet it got the same items back and looped forever.)
  let done = 0, cur = null;
  const seen = new Set();
  try {
    for (;;) {
      let q = query(sub(S.ctx.dev, "recycleBin"), orderBy("deletedAt", "desc"), limit(300));
      if (cur) q = query(q, startAfter(cur));
      const snap = await getDocs(q);
      const fresh = snap.docs.filter((d) => !seen.has(d.id));
      if (!fresh.length) break;
      fresh.forEach((d) => seen.add(d.id));
      await purgeBin(S.ctx.dev, fresh.map((d) => ({ id: d.id, ...d.data() })));
      done += fresh.length;
      btn.textContent = "Emptying… " + done;
      busy(true, "Emptying… " + done); busy(false);
      if (snap.size < 300) break;
      cur = snap.docs[snap.docs.length - 1];
    }
    S.items = []; S.cursor = null; S.more = false; S.counts = {}; S.sel.set.clear();
    toast("Recycle bin emptied — " + done + " item" + (done === 1 ? "" : "s") + " deleted for good");
  } catch (e) { toast("Stopped after " + done + ": " + e.message); }
  finally { busy(false); }
  btn.disabled = false; btn.textContent = "Empty bin";
  renderSections(); selectSection(S.section, true);
}

export function unmount() { document.querySelectorAll(".lb, .modal").forEach((x) => x.remove()); S = null; }

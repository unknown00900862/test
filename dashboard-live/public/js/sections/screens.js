import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, getCountFromServer, setDoc } from "../fb.js";
import { shotRows, countShotsRange } from "../shotstore.js";
import { $, esc, h, fmtTimeSec, fmtDay, fmtDateTime, thumbSrc, fullSrc, loading, empty, errorBox, appEmoji, toast,
  confirmBox, promptBox, selectBar, removeSelectBar, busy } from "../util.js";
import { deleteShots, deleteHourFolder, setShotImportant, setHourImportant, setDayImportant, renameHour, renameDay, loadDayFlags,
  setDeviceFields, sendCommand } from "../actions.js";
import { timeAgo } from "../util.js";

let PAGE = +(localStorage.getItem("fs_perpage") || (window.innerWidth < 860 ? 24 : 60));
import { icon } from "../icons.js";
const cbx = (on) => '<span class="cbx' + (on ? " on" : "") + '">' + (on ? icon("check", 11) : "") + "</span>";
const starIc = (on) => icon("star", 20, on ? "fill" : "");
let S = null;   // section state for the current mount
const INTERVALS = [[0, "Off"], [10000, "Every 10 s"], [20000, "Every 20 s"], [30000, "Every 30 s"], [60000, "Every 1 min"], [300000, "Every 5 min"]];

// Hours the user just edited (deleted screenshots / an hour / a day). getCountFromServer runs a
// server-side aggregation that does NOT see pending local deletes, so for a short window after an
// edit we trust the count the delete already wrote to the hours doc and skip the server re-count —
// otherwise a stale aggregation would re-inflate the number we just corrected (the "still shows the
// old count" bug). After the window the server has caught up and verify can safely reconcile again.
// 10 minutes, and PERSISTED to localStorage: Firestore's server aggregation can lag well past 30s
// after a delete (and an in-memory Map was wiped by any reload), so a stale re-count kept resurrecting
// just-deleted screenshots. We now ignore the server count for an edited hour for a full window that
// survives reloads, by which time the aggregation has caught up.
const RECENT_EDIT_MS = 10 * 60000;
const EDIT_LS_KEY = "fs_recentEdits";
function loadEdits() {
  try {
    const o = JSON.parse(localStorage.getItem(EDIT_LS_KEY) || "{}"), m = new Map(), now = Date.now();
    for (const k in o) if (now - o[k] < RECENT_EDIT_MS) m.set(+k, o[k]);
    return m;
  } catch (e) { return new Map(); }
}
const recentEdits = loadEdits();   // hourStart -> time last edited
function saveEdits() { try { localStorage.setItem(EDIT_LS_KEY, JSON.stringify(Object.fromEntries(recentEdits))); } catch (e) {} }
function markEdited(hourStarts) { const t = Date.now(); (hourStarts || []).forEach((hs) => recentEdits.set(+hs, t)); saveEdits(); }
function editedRecently(hs) { const t = recentEdits.get(+hs); return t != null && Date.now() - t < RECENT_EDIT_MS; }

function paintCapture(dv) {
  if (!S || !S.el) return;
  if (dv && dv.lastSeen) S.dv = dv; else dv = S.dv || dv || {};   // keep the freshest device status
  if (!dv.lastSeen) { $("#scWarn", S.el).innerHTML = ""; return; }  // status not loaded yet - don't guess
  const sel = $("#scInterval", S.el), iv = dv.captureIntervalMs != null ? dv.captureIntervalMs : 30000;
  if (document.activeElement !== sel) { sel.value = String(iv); if (!sel.value) sel.value = "30000"; }
  $("#scTap", S.el).checked = dv.captureOnClick !== false;
  // Stall warning: phone is online but no new screenshot for a long time -> capture is probably off on the phone.
  const w = $("#scWarn", S.el), newest = S.newest || 0, ls = dv.lastSeen || 0, gap = Date.now() - newest;
  let msg = "";
  if (iv === 0) msg = "⏸️ Auto-capture is <b>Off</b> — only taps and “Capture now” take screenshots.";
  else if (newest && gap > Math.max(20 * 60000, 8 * iv)) {
    msg = Date.now() - ls < 15 * 60000
      ? "⚠️ No new screenshots for <b>" + esc(timeAgo(newest).replace(" ago", "")) + "</b> although the phone is online. Screen capture is probably switched off on the phone — open Settings › Accessibility › Family Safety and turn it on, and set the app's battery to Unrestricted."
      : "📴 The phone has been offline since " + esc(timeAgo(ls)) + " — screenshots will resume when it reconnects.";
  }
  w.innerHTML = msg ? '<div class="warn-box">' + msg + "</div>" : "";
}
export function onDevice(dv) { paintCapture(dv); }

const hourLabel = (hs) => new Date(hs).toLocaleTimeString([], { hour: "numeric" });
const dayName = (d) => (S.flags[d.key] && S.flags[d.key].label) || fmtDay(d.start);
const dayStar = (d) => !!(S.flags[d.key] && S.flags[d.key].important);

async function loadHours(ctx, days) {
  const since = Date.now() - days * 86400000;
  const snap = await getDocs(query(sub(ctx.dev, "hours"), where("hourStart", ">=", since), orderBy("hourStart", "desc")));
  return snap.docs.map((d) => d.data()).filter((x) => (x.count || 0) > 0 && x.hourStart);
}

function groupDays(hours) {
  const m = new Map();
  for (const x of hours) {
    const k = x.day || new Date(x.hourStart).toISOString().slice(0, 10);
    if (!m.has(k)) m.set(k, { key: k, start: x.hourStart, count: 0, hours: [] });
    const g = m.get(k); g.count += x.count || 0; g.hours.push(x); if (x.hourStart < g.start) g.start = x.hourStart;
  }
  const out = [...m.values()].sort((a, b) => b.start - a.start);
  out.forEach((g) => g.hours.sort((a, b) => b.hourStart - a.hourStart));
  return out;
}

function invalidate() {
  [...S.ctx.cache.keys()].filter((k) => /^(hours|shots:|cnt:|ov_counts|dayflags)/.test(k)).forEach((k) => S.ctx.cache.delete(k));
}

export async function mount(view, ctx) {
  S = { ctx, days: 7, dayKey: null, hour: null, shots: [], cursor: null, more: false, el: null, flags: {}, sel: { mode: null, set: new Set() } };
  S.el = h('<div><div class="page-h"><h2>Screenshots</h2><span class="sp"></span>' +
    '<button class="small" id="scSelect">' + icon("select", 16) + 'Select</button><button class="small ghost" id="scRefresh" title="Reload">' + icon("refresh", 16) + '</button></div>' +
    '<div class="card capbar"><label class="muted small" style="display:flex;gap:6px;align-items:center">Auto-capture <select id="scInterval">' +
    INTERVALS.map(([v, l]) => '<option value="' + v + '"' + (v === 30000 ? " selected" : "") + ">" + l + "</option>").join("") + '</select></label>' +
    '<label class="small" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="scTap" style="width:auto"> Capture on every tap</label>' +
    '<span style="flex:1"></span><label class="muted small" style="display:flex;gap:6px;align-items:center">Per page <select id="scPer">' +
    [24, 48, 60, 100, 200, 300, 500].map((n) => '<option value="' + n + '"' + (n === PAGE ? " selected" : "") + ">" + n + "</option>").join("") + "</select></label>" +
    '<button class="small primary" id="scCapNow">' + icon("camera", 16) + 'Capture now</button></div><div id="scWarn"></div>' +
    '<div class="chips hidden" id="scSelModes" style="margin-bottom:10px">' +
    '<span class="chip" data-sm="shots">' + icon("image", 15) + ' Screenshots</span><span class="chip" data-sm="hours">' + icon("clock", 15) + ' Hour folders</span><span class="chip" data-sm="days">' + icon("calendar", 15) + ' Day folders</span></div>' +
    '<div class="chips days" id="scDays"></div><div class="folder-acts" id="scDayActs"></div>' +
    '<div class="hours" id="scHours"></div><div class="folder-acts" id="scHourActs"></div><div id="scGrid"></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  $("#scRefresh", S.el).onclick = () => { invalidate(); reload(); };
  $("#scSelect", S.el).onclick = () => setSelMode(S.sel.mode ? null : "shots");
  $("#scSelModes", S.el).onclick = (e) => { const c = e.target.closest("[data-sm]"); if (c) setSelMode(c.dataset.sm); };
  $("#scInterval", S.el).onchange = async (e) => {
    try { await setDeviceFields(ctx.dev, { captureIntervalMs: +e.target.value }); ctx.device.captureIntervalMs = +e.target.value; toast("Auto-capture: " + e.target.selectedOptions[0].text); paintCapture(ctx.device); }
    catch (err) { toast(err.message); }
  };
  $("#scTap", S.el).onchange = async (e) => { try { await setDeviceFields(ctx.dev, { captureOnClick: e.target.checked }); toast("Capture on tap " + (e.target.checked ? "on" : "off")); } catch (err) { toast(err.message); } };
  $("#scPer", S.el).onchange = (e) => {
    PAGE = +e.target.value; localStorage.setItem("fs_perpage", PAGE);
    [...ctx.cache.keys()].filter((k) => k.startsWith("shots:")).forEach((k) => ctx.cache.delete(k));
    if (S.hour) openHour(S.hour);
  };
  $("#scCapNow", S.el).onclick = async (e) => {
    const b = e.target; b.disabled = true; b.textContent = "Capturing…";
    try { await sendCommand(ctx.dev, { type: "burst", count: 12, intervalMs: 5000 }); toast("Capturing 12 screenshots — tap ↻ in a minute to see them"); }
    catch (err) { toast("Couldn't reach the phone: " + err.message); }
    setTimeout(() => { b.disabled = false; b.innerHTML = icon("camera", 16) + "Capture now"; }, 8000);
  };
  paintCapture(ctx.device || {});
  await reload();
}

async function reload() {
  const { ctx } = S, mine = S;
  $("#scDays", S.el).innerHTML = ""; $("#scHours", S.el).innerHTML = ""; $("#scGrid", S.el).innerHTML = loading("Loading folders…");
  let hours = ctx.cache.get("hours" + S.days), flags = ctx.cache.get("dayflags");
  try {
    if (!hours) { hours = await loadHours(ctx, S.days); ctx.cache.set("hours" + S.days, hours); }
    if (!flags) { flags = await loadDayFlags(ctx.dev).catch(() => ({})); ctx.cache.set("dayflags", flags); }
  } catch (e) { if (S === mine) $("#scGrid", S.el).innerHTML = errorBox(e); return; }
  if (S !== mine) return;
  S.flags = flags;
  S.newest = hours.reduce((a, x) => Math.max(a, x.lastTime || x.hourStart || 0), 0);
  paintCapture(ctx.device || {});
  S.dayList = groupDays(hours);
  if (!S.dayList.length) { $("#scGrid", S.el).innerHTML = empty("🖼️", "No screenshots in the last " + S.days + " days."); renderDays(); return; }
  if (!S.dayList.some((d) => d.key === S.dayKey)) S.dayKey = S.dayList[0].key;
  renderDays();
  selectDay(S.dayKey);
}

// ---------- day / hour chips ----------
function renderDays() {
  const box = $("#scDays", S.el), sm = S.sel.mode;
  box.innerHTML = (S.dayList || []).map((d) => '<span class="chip' + (d.key === S.dayKey ? " on" : "") + (sm === "days" && S.sel.set.has(d.key) ? " sel" : "") + '" data-day="' + d.key + '">' +
    (sm === "days" ? cbx(S.sel.set.has(d.key)) : "") + (dayStar(d) ? "⭐ " : "") + esc(dayName(d)) + ' <span class="n">' + d.count + "</span></span>").join("") +
    (sm ? "" : '<span class="chip" data-older="1">⋯ Older days</span>');
  box.onclick = (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    if (c.dataset.older) { S.days += 7; reload(); return; }
    if (S.sel.mode === "days") { toggleSel(c.dataset.day); renderDays(); return; }
    S.dayKey = c.dataset.day; renderDays(); selectDay(S.dayKey);
  };
  renderDayActs();
}

function renderDayActs() {
  const d = (S.dayList || []).find((x) => x.key === S.dayKey), box = $("#scDayActs", S.el);
  if (!d || S.sel.mode) { box.innerHTML = ""; return; }
  box.innerHTML = '<span class="muted small" style="align-self:center">Day folder:</span><button class="ghost" data-a="rename">' + icon("edit", 15) + ' Rename</button>' +
    '<button class="ghost" data-a="star">' + (dayStar(d) ? icon("star", 15, "fill") + " Unmark" : icon("star", 15) + " Mark important") + '</button><button class="ghost" data-a="del">' + icon("trash", 15) + ' Delete day</button>';
  box.onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) dayAction(d, b.dataset.a); };
}

function selectDay(key) {
  const day = S.dayList.find((d) => d.key === key); if (!day) return;
  renderHours(day);
  openHour(day.hours[0]);
  verifyCounts(day);
}

function renderHours(day) {
  const box = $("#scHours", S.el), sm = S.sel.mode;
  box.innerHTML = day.hours.map((x) => '<span class="chip' + (S.hour && S.hour.hourStart === x.hourStart ? " on" : "") +
    (sm === "hours" && S.sel.set.has(x.hourStart) ? " sel" : "") + (x.count ? "" : " hidden") + '" data-hs="' + x.hourStart + '">' +
    (sm === "hours" ? cbx(S.sel.set.has(x.hourStart)) : "") + (x.important ? "⭐ " : "") +
    esc(x.label || hourLabel(x.hourStart)) + ' <span class="n">' + x.count + "</span></span>").join("");
  box.onclick = (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    if (S.sel.mode === "hours") { toggleSel(+c.dataset.hs); renderHours(day); return; }
    openHour(day.hours.find((x) => String(x.hourStart) === c.dataset.hs));
  };
  renderHourActs();
}

function renderHourActs() {
  const x = S.hour, box = $("#scHourActs", S.el);
  if (!x || S.sel.mode) { box.innerHTML = ""; return; }
  box.innerHTML = '<span class="muted small" style="align-self:center">Hour folder:</span><button class="ghost" data-a="rename">' + icon("edit", 15) + ' Rename</button>' +
    '<button class="ghost" data-a="star">' + (x.important ? icon("star", 15, "fill") + " Unmark" : icon("star", 15) + " Mark important") + '</button><button class="ghost" data-a="del">' + icon("trash", 15) + ' Delete hour</button>';
  box.onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) hourAction(x, b.dataset.a); };
}

/** Stored hour counters drift. Count the real screenshots per hour (1 cheap aggregation read each),
 *  show the true numbers, and repair the stored counter. */
async function verifyCounts(day) {
  const mine = S;
  await Promise.all(day.hours.map(async (x) => {
    // Just edited? The delete already wrote the correct count to the hours doc (loaded into x.count);
    // a server aggregation here would be stale and clobber it, so leave it alone this window.
    if (editedRecently(x.hourStart)) return;
    const key = "cnt:" + x.hourStart;
    let n = S.ctx.cache.get(key);
    if (n === undefined) {
      try {
        n = await countShotsRange(S.ctx.dev, x.hourStart, x.hourEnd || x.hourStart + 3600000, true);
      } catch (e) { return; }
      if (S !== mine) return;
      S.ctx.cache.set(key, n);
      if (n !== x.count) { try { await setDoc(doc(db, "devices", S.ctx.dev, "hours", String(x.hourStart)), { count: n }, { merge: true }); } catch (e) {} }
    }
    x.count = n;
  }));
  if (S !== mine) return;
  day.count = day.hours.reduce((a, x) => a + (x.count || 0), 0);
  if (S.dayKey === day.key) renderHours(day);
  const dc = S.el.querySelector('#scDays [data-day="' + day.key + '"] .n'); if (dc) dc.textContent = day.count;
}

// ---------- grid ----------
async function openHour(x) {
  if (!x) return;
  S.hour = x;
  [...$("#scHours", S.el).children].forEach((c) => c.classList.toggle("on", c.dataset.hs === String(x.hourStart)));
  renderHourActs();
  const key = "shots:" + x.hourStart, cached = S.ctx.cache.get(key);
  if (cached) { Object.assign(S, cached); renderGrid(); if (S.more === false) await reconcileHourCount(x); return; }
  S.shots = []; S.cursor = null; S.more = false;
  $("#scGrid", S.el).innerHTML = loading("Loading screenshots…");
  await loadPage();
}

async function loadPage() {
  const x = S.hour, mine = S, he = x.hourEnd || x.hourStart + 3600000;
  let q = query(sub(S.ctx.dev, "screens"), where("time", ">=", x.hourStart), where("time", "<", he), orderBy("time", "desc"), limit(PAGE));
  if (S.cursor) q = query(q, startAfter(S.cursor));
  let snap;
  try { snap = await getDocs(q); } catch (e) { if (S === mine) $("#scGrid", S.el).innerHTML = errorBox(e); return; }
  if (S !== mine || S.hour !== x) return;
  S.shots = S.shots.concat(shotRows(snap).sort((a, b) => b.time - a.time));
  S.cursor = snap.docs[snap.docs.length - 1] || S.cursor;
  S.more = snap.size === PAGE;
  S.ctx.cache.set("shots:" + x.hourStart, { shots: S.shots, cursor: S.cursor, more: S.more });
  renderGrid();
  if (S.more === false) await reconcileHourCount(x);   // whole hour loaded -> the real total is exact
}

// Repair a drifted hour counter from the screenshots actually present (free — no extra read; works
// even when the daily read quota is exhausted, unlike verifyCounts' server aggregation). This is what
// fixes an hour that shows e.g. "50" but has 0 real screenshots (its screens docs were removed by the
// 30-day cleanup / migration without the counter being updated). Only call once the hour is fully
// loaded, so S.shots.length is the true count.
async function reconcileHourCount(x) {
  const real = S.shots.length;
  if (real === x.count) return;
  x.count = real;
  S.ctx.cache.set("cnt:" + x.hourStart, real);
  try { await setDoc(doc(db, "devices", S.ctx.dev, "hours", String(x.hourStart)), { count: real }, { merge: true }); } catch (e) {}
  const day = S.dayList && S.dayList.find((d) => d.key === S.dayKey);
  if (day) {
    renderHours(day);
    day.count = day.hours.reduce((a, h) => a + (h.count || 0), 0);
    const dc = S.el.querySelector('#scDays [data-day="' + day.key + '"] .n'); if (dc) dc.textContent = day.count;
  }
}

function renderGrid() {
  const box = $("#scGrid", S.el), selShots = S.sel.mode === "shots";
  if (!S.shots.length) { box.innerHTML = empty("🖼️", "No screenshots in this hour."); return; }
  const grid = h('<div class="shots"></div>');
  S.shots.forEach((s, i) => {
    const on = selShots && S.sel.set.has(s.id);
    const cell = h('<div class="shot' + (on ? " sel" : "") + '" data-i="' + i + '"><img alt="" loading="lazy" decoding="async"><div class="cap"><span>' +
      esc(fmtTimeSec(s.time || 0)) + "</span><span>" + (s.pkg ? appEmoji(s.pkg) : "") + (s.type === "instant" ? "⚡" : "") + "</span></div>" +
      (s.important ? '<span class="star">⭐</span>' : "") + (selShots ? '<span class="pick">' + (on ? "✓" : "") + "</span>" : "") + "</div>");
    const img = cell.firstElementChild;
    img.onload = () => img.classList.add("ok");
    img.onerror = () => { img.replaceWith(h('<div class="gone"><span>🗑️</span>Image deleted<br>from storage</div>')); };
    const src = thumbSrc(s);
    if (src) img.src = src; else img.onerror();
    grid.appendChild(cell);
  });
  grid.onclick = (e) => {
    const c = e.target.closest(".shot"); if (!c) return;
    const s = S.shots[+c.dataset.i];
    if (S.sel.mode === "shots") { toggleSel(s.id); renderGrid(); return; }
    openViewer(+c.dataset.i);
  };
  box.innerHTML = ""; box.appendChild(grid);
  if (S.more) {
    const b = h('<button class="more">Load more</button>');
    b.onclick = () => { b.disabled = true; loadPage(); };
    box.appendChild(b);
  }
}

// ---------- selection ----------
function setSelMode(mode) {
  S.sel = { mode, set: new Set() };
  $("#scSelect", S.el).innerHTML = mode ? "Done" : icon("select", 16) + "Select";
  $("#scSelModes", S.el).classList.toggle("hidden", !mode);
  S.el.querySelectorAll("[data-sm]").forEach((c) => c.classList.toggle("on", c.dataset.sm === mode));
  renderDays();
  const day = S.dayList && S.dayList.find((d) => d.key === S.dayKey);
  if (day) renderHours(day);
  renderGrid();
  paintBar();
}
function toggleSel(k) { if (S.sel.set.has(k)) S.sel.set.delete(k); else S.sel.set.add(k); paintBar(); }

function paintBar() {
  if (!S.sel.mode) { removeSelectBar(S.el); return; }
  const n = S.sel.set.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "star", label: icon("star", 15, "fill") + " Mark", disabled: !n }, { key: "unstar", label: icon("star", 15) + " Unmark", disabled: !n },
      { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: selAction,
  });
}

async function selAction(a) {
  const mode = S.sel.mode, day = S.dayList.find((d) => d.key === S.dayKey), dev = S.ctx.dev;
  if (a === "all") {
    const all = mode === "shots" ? S.shots.map((s) => s.id) : mode === "hours" ? (day ? day.hours.map((x) => x.hourStart) : []) : S.dayList.map((d) => d.key);
    const allOn = all.length && all.every((k) => S.sel.set.has(k));
    all.forEach((k) => allOn ? S.sel.set.delete(k) : S.sel.set.add(k));
    setSelMode2();
    return;
  }
  const keys = [...S.sel.set];
  if (a === "star" || a === "unstar") {
    const v = a === "star";
    // Optimistic: update local state + re-render NOW; the write syncs in the background. (Awaiting the
    // write froze the ⭐ until a refresh whenever the daily write quota was used up.)
    if (mode === "shots") keys.forEach((id) => { const s = S.shots.find((x) => x.id === id); if (s) s.important = v; });
    else if (mode === "hours") keys.forEach((hs) => S.dayList.forEach((d) => d.hours.forEach((x) => { if (x.hourStart === hs) x.important = v; })));
    else keys.forEach((k) => { S.flags[k] = { ...(S.flags[k] || {}), important: v }; });
    toast((v ? "Marked " : "Unmarked ") + keys.length + " as important");
    setSelMode(mode);
    const w = mode === "shots" ? (k) => setShotImportant(dev, k, v) : mode === "hours" ? (k) => setHourImportant(dev, +k, v) : (k) => setDayImportant(dev, k, v);
    Promise.all(keys.map(w)).catch(() => {});
    return;
  }
  if (a === "del") {
    if (mode === "shots") {
      const shots = S.shots.filter((s) => S.sel.set.has(s.id));
      const imp = shots.filter((s) => s.important).length;
      if (!(await confirmBox({ title: "Delete " + (shots.length - imp) + " screenshot" + (shots.length - imp === 1 ? "" : "s") + "?",
        message: "They go to the recycle bin (restorable for 7 days)." + (imp ? " " + imp + " marked ⭐ will be kept." : ""), okText: "Delete" }))) return;
      await run(() => deleteShots(dev, shots), [S.hour.hourStart]);
    } else if (mode === "hours") {
      const hours = day.hours.filter((x) => S.sel.set.has(x.hourStart) && !x.important && !dayStar(day));
      if (!hours.length) { toast("Nothing deletable — ⭐ folders are protected."); return; }
      if (!(await confirmBox({ title: "Delete " + hours.length + " hour folder" + (hours.length === 1 ? "" : "s") + "?", message: "Their screenshots go to the recycle bin. ⭐ screenshots are kept.", okText: "Delete" }))) return;
      await run(async () => { let d = 0, k = 0; for (const x of hours) { const r = await deleteHourFolder(dev, x); d += r.deleted; k += r.kept; } return { deleted: d, kept: k }; }, hours.map((x) => x.hourStart));
    } else {
      const days = S.dayList.filter((d) => S.sel.set.has(d.key) && !dayStar(d));
      if (!days.length) { toast("Nothing deletable — ⭐ days are protected."); return; }
      if (!(await confirmBox({ title: "Delete " + days.length + " day folder" + (days.length === 1 ? "" : "s") + "?", message: "Their screenshots go to the recycle bin. ⭐ hours and screenshots are kept.", okText: "Delete" }))) return;
      await run(async () => { let d = 0, k = 0; for (const g of days) for (const x of g.hours) { if (x.important) continue; const r = await deleteHourFolder(dev, x); d += r.deleted; k += r.kept; } return { deleted: d, kept: k }; }, days.flatMap((g) => g.hours.map((x) => x.hourStart)));
    }
  }
}
function setSelMode2() { renderDays(); const day = S.dayList.find((d) => d.key === S.dayKey); if (day) renderHours(day); renderGrid(); paintBar(); }

async function run(fn, affected) {
  const bar = S.el.querySelector(".selbar"); if (bar) bar.innerHTML = '<span class="spin"></span> Working…';
  busy(true, "Deleting…");
  try {
    const r = await fn();
    toast("Moved " + r.deleted + " to the recycle bin" + (r.kept ? " · " + r.kept + " ⭐ kept" : ""));
  } catch (e) { toast("Delete failed: " + e.message); }
  finally { busy(false); }
  S.sel = { mode: null, set: new Set() };
  markEdited(affected);
  invalidateAfterDelete(affected);
  setSelMode(null); reload();
}

// After a delete: drop the folder lists (so counts re-read from the corrected hours docs) and the
// edited hours' cached shot pages + count, but KEEP every other hour's cached count so reload doesn't
// re-run a server aggregation for the whole day (the lag). The edited hours are also skipped by
// verifyCounts for RECENT_EDIT_MS, so their corrected count is never clobbered by a stale re-count.
function invalidateAfterDelete(affected) {
  const c = S.ctx.cache;
  [...c.keys()].filter((k) => /^(hours|dayflags|ov_counts)/.test(k)).forEach((k) => c.delete(k));
  (affected || []).forEach((hs) => { c.delete("shots:" + hs); c.delete("cnt:" + hs); });
}

// ---------- folder actions ----------
async function dayAction(d, a) {
  const dev = S.ctx.dev;
  if (a === "rename") {
    const auto = fmtDay(d.start), v = await promptBox({ title: "Rename day folder", value: dayName(d), hint: "Clear it to go back to the date." });
    if (v === null) return;
    const reset = !v || v === auto;
    try { await renameDay(dev, d.key, reset ? null : v); S.flags[d.key] = { ...(S.flags[d.key] || {}), label: reset ? undefined : v }; renderDays(); }
    catch (e) { toast("Rename failed: " + e.message); }
  } else if (a === "star") {
    const v = !dayStar(d);
    try { await setDayImportant(dev, d.key, v); S.flags[d.key] = { ...(S.flags[d.key] || {}), important: v }; renderDays(); } catch (e) { toast(e.message); }
  } else if (a === "del") {
    if (dayStar(d)) { toast("This day is ⭐ important — unmark it first."); return; }
    if (!(await confirmBox({ title: "Delete all screenshots of " + dayName(d) + "?", message: "They go to the recycle bin (7 days). ⭐ hours and screenshots are kept.", okText: "Delete day" }))) return;
    S.sel = { mode: "days", set: new Set([d.key]) };
    await run(async () => { let del = 0, k = 0; for (const x of d.hours) { if (x.important) continue; const r = await deleteHourFolder(dev, x); del += r.deleted; k += r.kept; } return { deleted: del, kept: k }; }, d.hours.map((x) => x.hourStart));
  }
}

async function hourAction(x, a) {
  const dev = S.ctx.dev, day = S.dayList.find((d) => d.key === S.dayKey);
  if (a === "rename") {
    const auto = hourLabel(x.hourStart), v = await promptBox({ title: "Rename hour folder", value: x.label || auto, hint: "Clear it to go back to the time." });
    if (v === null) return;
    const reset = !v || v === auto;
    try { await renameHour(dev, x.hourStart, reset ? null : v); x.label = reset ? undefined : v; renderHours(day); } catch (e) { toast("Rename failed: " + e.message); }
  } else if (a === "star") {
    try { await setHourImportant(dev, x.hourStart, !x.important); x.important = !x.important; renderHours(day); } catch (e) { toast(e.message); }
  } else if (a === "del") {
    if (x.important || (day && dayStar(day))) { toast("This folder is ⭐ important — unmark it first."); return; }
    if (!(await confirmBox({ title: "Delete the " + (x.label || hourLabel(x.hourStart)) + " folder?", message: "Its screenshots go to the recycle bin (7 days). ⭐ screenshots are kept.", okText: "Delete hour" }))) return;
    await run(() => deleteHourFolder(dev, x), [x.hourStart]);
  }
}

// ---------- full-screen viewer ----------
async function fullFor(s) {
  if (s._full) return s._full;
  let src = fullSrc(s);
  if (!src) {   // older split format: full image lives in screenFull/{id}
    try {
      const d = await getDoc(doc(db, "devices", S.ctx.dev, "screenFull", s.id));
      if (d.exists() && d.data().image) src = "data:image/" + (d.data().fmt || "webp") + ";base64," + d.data().image;
    } catch (e) {}
  }
  s._full = src || thumbSrc(s);
  return s._full;
}

function openViewer(i) {
  const list = S.shots;
  const lb = h('<div class="lb"><span class="spin"></span><img alt=""><button class="lb-btn x" title="Close">' + icon("x", 20) + '</button>' +
    '<button class="lb-btn dl" title="Download">' + icon("download", 20) + '</button><button class="lb-btn imp" title="Important">' + starIc(false) + '</button><button class="lb-btn del" title="Delete">' + icon("trash", 20) + '</button>' +
    '<button class="lb-btn prev" title="Previous">' + icon("left", 22) + '</button><button class="lb-btn next" title="Next">' + icon("right", 22) + '</button><div class="info"></div></div>');
  document.body.appendChild(lb);
  const img = $("img", lb), info = $(".info", lb), spin = $(".spin", lb);
  img.onerror = () => { spin.style.display = "none"; img.removeAttribute("src"); info.textContent = "This image was deleted from storage · " + info.textContent; };
  let cur = i;
  async function show(n) {
    if (n < 0 || n >= list.length) return;
    cur = n; const s = list[n];
    img.style.opacity = ".35"; spin.style.display = "";
    info.textContent = fmtDateTime(s.time || 0) + " · " + (n + 1) + " / " + list.length + (s.pkg ? " · " + s.pkg : "") + (s.category && s.category !== "other" ? " · " + s.category : "");
    $(".prev", lb).style.visibility = n > 0 ? "" : "hidden";
    $(".next", lb).style.visibility = n < list.length - 1 ? "" : "hidden";
    $(".imp", lb).innerHTML = starIc(s.important);
    if (!img.src) img.src = thumbSrc(s);
    const src = await fullFor(s);
    if (cur !== n) return;
    img.src = src; img.style.opacity = "1"; spin.style.display = "none";
  }
  function close() { document.removeEventListener("keydown", key); lb.remove(); renderGrid(); }
  function key(e) { if (e.key === "Escape") close(); else if (e.key === "ArrowLeft") show(cur - 1); else if (e.key === "ArrowRight") show(cur + 1); }
  document.addEventListener("keydown", key);
  $(".x", lb).onclick = close;
  $(".prev", lb).onclick = () => show(cur - 1);
  $(".next", lb).onclick = () => show(cur + 1);
  $(".imp", lb).onclick = () => {
    const s = list[cur], v = !s.important;
    s.important = v; $(".imp", lb).innerHTML = starIc(v); toast(v ? "Marked important" : "Unmarked");   // optimistic
    try { renderGrid(); } catch (e) {}
    setShotImportant(S.ctx.dev, s.id, v).catch(() => {});
  };
  $(".del", lb).onclick = async () => {
    const s = list[cur];
    if (s.important) { toast("⭐ important — unmark it first."); return; }
    if (!(await confirmBox({ title: "Delete this screenshot?", message: "It goes to the recycle bin (7 days).", okText: "Delete" }))) return;
    busy(true, "Deleting…");
    try {
      await deleteShots(S.ctx.dev, [s]);
      list.splice(cur, 1);
      markEdited([S.hour.hourStart]);                               // protect the corrected count from a stale re-count
      if (S.hour.count) S.hour.count = Math.max(0, S.hour.count - 1);  // reflect the delete in the hour chip now
      S.ctx.cache.delete("cnt:" + S.hour.hourStart);
      S.ctx.cache.set("shots:" + S.hour.hourStart, { shots: S.shots, cursor: S.cursor, more: S.more });
      const day = S.dayList && S.dayList.find((d) => d.key === S.dayKey); if (day) renderHours(day);
      toast("Moved to the recycle bin");
      if (!list.length) close(); else show(Math.min(cur, list.length - 1));
    } catch (e) { toast("Delete failed: " + e.message); } finally { busy(false); }
  };
  $(".dl", lb).onclick = async () => {
    const s = list[cur], src = await fullFor(s);
    try {
      const blob = await (await fetch(src)).blob();
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
      a.download = "screenshot_" + new Date(s.time || 0).toISOString().replace(/[:.]/g, "-") + ".jpg";
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { window.open(src, "_blank"); }
  };
  lb.addEventListener("click", (e) => { if (e.target === lb) close(); });
  let x0 = null;
  lb.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  lb.addEventListener("touchend", (e) => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) show(cur + (dx < 0 ? 1 : -1)); x0 = null; });
  show(i);
}

export function unmount() { document.querySelectorAll(".lb, .modal").forEach((x) => x.remove()); S = null; }

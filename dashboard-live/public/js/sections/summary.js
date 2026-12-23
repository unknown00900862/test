// "Summary" — what happened in a chosen period (today-so-far / yesterday / any day, narrowable to a
import { countShotsRange, shotsRange } from "../shotstore.js";
// single hour): a factual digest of every category with counts, expandable item lists, cross-category
// bulk delete (checkboxes → recycle bin, restorable), and an export. No AI, nothing leaves Firebase.
// (An optional AI-written paragraph can be enabled later; it would send text to Google's free AI.)
import { sub, getDocs, query, where, orderBy, limit, startAfter, getCountFromServer } from "../fb.js";
import { eventsRange } from "../evstore.js";
import { $, esc, h, fmtDateTime, fmtTime, fmtTimeSec, fmtDay, dayKey, startOfDay, loading, empty, errorBox,
  toast, confirmBox, promptBox, sheet, appEmoji, APP_NAMES, isNotifNoise, notifConv, isOutgoing, thumbSrc, CLD, isDeletedText, matchDeleted, CHAT_PKGS } from "../util.js";
import { binAndDelete } from "../actions.js";
import { icon } from "../icons.js";

// key, collection, emoji, label, recycle-bin kind, line(doc)->preview text
const CATS = [
  ["screens", "screens", "🖼️", "Screenshots", "screenshot", (d) => fmtTimeSec(d.time || 0)],
  ["notifications", "notifications", "💬", "Chats & notifications", "notif", (d) => (isOutgoing(d) ? "You: " : (d.sender ? d.sender + ": " : "")) + (d.text || d.title || "")],
  ["events", "events", "🔗", "Links & text", "other", (d) => (d.type === "link" ? "🔗 " : d.type === "tap" ? "👆 " : "💬 ") + (d.url || d.text || "")],
  ["callLogs", "callLogs", "📞", "Phone calls", "call", (d) => (d.type || "call") + " · " + (d.name || d.number || "") + (d.deleted ? " · deleted on phone" : "")],
  ["appCalls", "appCalls", "📱", "App calls", "appCall", (d) => (d.app || "App") + " · " + (d.contact || "") + " · " + (d.direction || "")],
  ["media", "media", "🎧", "Audio & video", "other", (d) => (d.kind === "video" ? "🎬 " : "🎧 ") + (d.fileName || "")],
  ["locations", "locations", "📍", "Locations", "other", (d) => (d.lat != null ? d.lat.toFixed(4) + ", " + d.lng.toFixed(4) : "location") + (d.accuracy ? " ±" + Math.round(d.accuracy) + "m" : "")],
  ["activity", "activity", "📊", "App usage", "other", (d) => (APP_NAMES[d.package] || d.app || d.package || "app") + (d.minutes ? " · " + d.minutes + " min" : "")],
];
const HOURS = [["all", "All hours"]].concat(Array.from({ length: 24 }, (_, h) => [String(h), (h % 12 || 12) + (h < 12 ? " am" : " pm")]));
let S = null;

export async function mount(view, ctx) {
  S = { ctx, day: startOfDay(), to: null, hour: "all", el: null, open: null, sel: new Set(), data: {} };
  S.el = h('<div><div class="page-h"><h2>Summary</h2><span class="sp"></span>' +
    '<span class="chip on" data-day="today">Today</span><span class="chip" data-day="yest">Yesterday</span>' +
    '<label class="muted small sm-range">From <input type="date" id="smFrom" class="small" style="width:auto"></label>' +
    '<label class="muted small sm-range">to <input type="date" id="smTo" class="small" style="width:auto"></label>' +
    '<select id="smHour" class="small">' + HOURS.map(([v, l]) => '<option value="' + v + '">' + l + "</option>").join("") + "</select>" +
    '<button class="small ghost" id="smRefresh" title="Reload">' + icon("refresh", 16) + "</button></div>" +
    '<p class="muted small" style="margin:-6px 0 12px">What happened in the chosen period. Tick categories to delete them (to the recycle bin), or export the whole summary.</p>' +
    '<div id="smBody">' + loading() + "</div>" +
    '<div class="sm-actions" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px">' +
    '<button class="small ghost" id="smSelAll">' + icon("select", 15) + " Select all</button>" +
    '<button class="small" id="smExport">' + icon("download", 15) + " Export summary</button>" +
    '<button class="small danger" id="smDelete" disabled>' + icon("trash", 15) + ' Delete ticked → recycle bin</button>' +
    '<button class="small ghost" id="smAI" title="Optional, needs setup">✨ AI summary</button></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);

  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-day]"); if (!c) return;
    S.day = c.dataset.day === "yest" ? startOfDay() - 86400000 : startOfDay(); S.to = null;
    S.el.querySelectorAll("[data-day]").forEach((x) => x.classList.toggle("on", x === c));
    $("#smFrom", S.el).value = ""; $("#smTo", S.el).value = ""; load();
  };
  $("#smFrom", S.el).onchange = (e) => {
    if (!e.target.value) return;
    S.day = new Date(e.target.value + "T00:00:00").getTime();
    S.el.querySelectorAll("[data-day]").forEach((x) => x.classList.remove("on"));
    load();
  };
  $("#smTo", S.el).onchange = (e) => {
    S.to = e.target.value ? new Date(e.target.value + "T00:00:00").getTime() : null;
    S.el.querySelectorAll("[data-day]").forEach((x) => x.classList.remove("on"));
    load();
  };
  $("#smHour", S.el).onchange = (e) => { S.hour = e.target.value; load(); };
  $("#smRefresh", S.el).onclick = () => load();
  $("#smSelAll", S.el).onclick = () => { const all = CATS.every(([k]) => S.sel.has(k)); CATS.forEach(([k]) => all ? S.sel.delete(k) : S.sel.add(k)); render(); };
  $("#smExport", S.el).onclick = exportSummary;
  $("#smDelete", S.el).onclick = deleteTicked;
  $("#smAI", S.el).onclick = aiSummary;
  load();
}

const isRange = () => S.to && S.to >= S.day;
const range = () => {
  if (isRange()) return { from: S.day, to: S.to + 86400000 };            // From..To (inclusive), hour ignored
  const from = S.hour === "all" ? S.day : S.day + Number(S.hour) * 3600000;
  const to = S.hour === "all" ? S.day + 86400000 : from + 3600000;
  return { from, to };
};
const periodLabel = () => isRange()
  ? fmtDay(S.day) + " → " + fmtDay(S.to)
  : fmtDay(S.day) + (S.hour === "all" ? "" : " · " + (HOURS.find(([v]) => v === S.hour) || [, ""])[1]) +
    (dayKey(S.day) === dayKey(Date.now()) && S.hour === "all" ? " (so far)" : "");

async function count(coll, r) {
  try { if (coll === "screens") return await countShotsRange(S.ctx.dev, r.from, r.to); return (await getCountFromServer(query(sub(S.ctx.dev, coll), where("time", ">=", r.from), where("time", "<", r.to)))).data().count; }
  catch (e) { return null; }
}
async function fetchRange(coll, r, max = 2000) {
  if (coll === "events") return (await eventsRange(S.ctx.dev, r.from, r.to, max)).reverse();
  if (coll === "screens") return (await shotsRange(S.ctx.dev, r.from, r.to, max)).slice(0, max);
  const out = []; let cur = null;
  for (;;) {
    let q = query(sub(S.ctx.dev, coll), where("time", ">=", r.from), where("time", "<", r.to), orderBy("time"), limit(500));
    if (cur) q = query(q, startAfter(cur));
    const snap = await getDocs(q);
    snap.docs.forEach((d) => out.push({ id: d.id, ...d.data() }));
    if (snap.size < 500 || out.length >= max) break;
    cur = snap.docs[snap.docs.length - 1];
  }
  return out;
}

async function load() {
  const body = $("#smBody", S.el), mine = S, r = range();
  body.innerHTML = loading("Counting " + periodLabel() + "…");
  S.sel.clear(); S.open = null; S.data = {};
  try {
    const counts = await Promise.all(CATS.map(([, coll]) => count(coll, r)));
    const contacts = await loadContactsInRange(r);
    if (S !== mine) return;
    S.counts = {}; CATS.forEach(([k], i) => (S.counts[k] = counts[i]));
    S.contacts = contacts;
  } catch (e) { if (S === mine) body.innerHTML = errorBox(e); return; }
  render();
}

async function loadContactsInRange(r) {
  try {
    const snap = await getDocs(sub(S.ctx.dev, "contacts"));
    const all = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    return {
      added: all.filter((c) => (c.firstSeen || 0) >= r.from && (c.firstSeen || 0) < r.to),
      changed: all.filter((c) => (c.updatedAt || 0) >= r.from && (c.updatedAt || 0) < r.to && (c.firstSeen || 0) < r.from && !c.deleted),
      deleted: all.filter((c) => c.deleted && (c.deletedAt || 0) >= r.from && (c.deletedAt || 0) < r.to),
      total: all.filter((c) => !c.deleted).length,
    };
  } catch (e) { return { added: [], changed: [], total: 0 }; }
}

function render() {
  const body = $("#smBody", S.el);
  let html = '<div class="card" style="margin-bottom:12px"><b>' + esc(periodLabel()) + "</b></div>";
  html += '<div class="card"><div class="sm-list">';
  for (const [k, coll, emoji, label] of CATS) {
    const n = S.counts[k];
    const on = S.sel.has(k);
    html += '<div class="row" data-k="' + k + '"><span class="rpick' + (on ? " on" : "") + '" data-pick="' + k + '">' + (on ? "✓" : "") + "</span>" +
      '<span class="call-ic">' + emoji + '</span><div class="grow tap" data-open="' + k + '"><div class="t1">' + esc(label) + "</div>" +
      '<div class="t2">' + (n == null ? "—" : n === 0 ? "nothing" : n + " item" + (n === 1 ? "" : "s")) + (S.open === k ? " · tap to collapse" : n ? " · tap to view" : "") + "</div></div>" +
      '<div class="r">' + (n || 0) + "</div></div>";
    if (S.open === k) html += '<div class="sm-detail" data-detail="' + k + '">' + loading("Loading…") + "</div>";
  }
  html += "</div></div>";
  // Contacts card (current / added / renamed — deletions aren't captured on the phone yet)
  const ct = S.contacts || { added: [], changed: [], deleted: [], total: 0 };
  html += '<div class="card" style="margin-top:12px"><div class="t1" style="padding:4px 0">👥 Contacts</div>' +
    '<div class="t2">' + ct.total + " saved in total · " + ct.added.length + " added · " + ct.changed.length + " renamed · " + (ct.deleted || []).length + " deleted in this period</div>" +
    (ct.added.length ? '<div class="sm-detail"><b>Added:</b><br>' + ct.added.map((c) => esc(c.displayName || "(no name)") + " · " + ((c.numbers || []).join(", ")) + " — " + fmtDateTime(c.firstSeen || 0)).join("<br>") + "</div>" : "") +
    (ct.changed.length ? '<div class="sm-detail"><b>Renamed:</b><br>' + ct.changed.map((c) => esc(c.displayName || "(no name)") + " — " + fmtDateTime(c.updatedAt || 0)).join("<br>") + "</div>" : "") +
    ((ct.deleted || []).length ? '<div class="sm-detail"><b>Deleted from the phone:</b><br>' + ct.deleted.map((c) => esc(c.displayName || "(no name)") + " · " + ((c.numbers || []).join(", ")) + " — " + fmtDateTime(c.deletedAt || 0)).join("<br>") + "</div>" : "") +
    '<div class="muted small" style="margin-top:6px">Deleted contacts appear here once the phone has the updated app (v1.21+). Per-contact name history is on the Contacts tab.</div></div>';
  body.innerHTML = html;

  body.querySelectorAll("[data-pick]").forEach((p) => p.onclick = (e) => {
    e.stopPropagation(); const k = p.dataset.pick;
    if (S.sel.has(k)) S.sel.delete(k); else S.sel.add(k);
    render();
  });
  body.querySelectorAll("[data-open]").forEach((o) => o.onclick = () => { const k = o.dataset.open; S.open = S.open === k ? null : k; render(); if (S.open === k) fillDetail(k); });
  if (S.open) fillDetail(S.open);
  $("#smDelete", S.el).disabled = S.sel.size === 0;
  $("#smDelete", S.el).innerHTML = icon("trash", 15) + " Delete ticked (" + S.sel.size + ") → recycle bin";
}

async function fillDetail(k) {
  const box = $('[data-detail="' + k + '"]', S.el); if (!box) return;
  const cat = CATS.find((c) => c[0] === k), r = range();
  if (!S.data[k]) {
    try { S.data[k] = await fetchRange(cat[1], r); } catch (e) { box.innerHTML = errorBox(e); return; }
  }
  let rows = S.data[k];
  const raw = rows.length;
  if (k === "notifications") rows = rows.filter((x) => !isNotifNoise(x));
  if (!rows.length) {
    // Count can be > 0 while the list looks empty: those were background/duplicate notifications
    // (e.g. "checking for new messages") that are hidden, so explain instead of a bare "Nothing".
    box.innerHTML = '<div class="muted small">' + (raw ? raw + " background / duplicate item" + (raw === 1 ? "" : "s") + " here — nothing worth showing individually." : "Nothing to show.") + "</div>";
    return;
  }
  // Screenshots: show actual thumbnails (a bare list of timestamps is useless). Each opens
  // the full image in a new tab; the time is a small caption + hover title.
  if (k === "screens") {
    box.innerHTML = '<div class="sm-shots">' + rows.slice(0, 120).map((d) => {
      const src = thumbSrc(d);
      const full = d.cldUrl || (d.cldId ? CLD + d.cldId : src);
      const when = fmtTimeSec(d.time || 0) + (d.pkg ? " · " + d.pkg : (d.name ? " · " + d.name : ""));
      return '<a class="sm-shot" href="' + esc(full) + '" target="_blank" rel="noopener" title="' + esc(when) + '">' +
        (src ? '<img loading="lazy" decoding="async" src="' + esc(src) + '">' : '<span class="sm-shot-ph">🖼️</span>') +
        '<span class="sm-shot-t">' + esc(fmtTime(d.time || 0)) + "</span></a>";
    }).join("") + "</div>" +
      (rows.length > 120 ? '<div class="muted small">…and ' + (rows.length - 120) + " more (open the Screenshots tab)</div>" : "");
    return;
  }
  box.innerHTML = rows.slice(0, 200).map((d) => '<div class="sm-item"><span class="muted small">' + esc(fmtTime(d.time || 0)) + "</span> " + esc(String(cat[5](d)).slice(0, 160)) + "</div>").join("") +
    (rows.length > 200 ? '<div class="muted small">…and ' + (rows.length - 200) + " more</div>" : "");
}

async function deleteTicked() {
  const cats = CATS.filter((c) => S.sel.has(c[0]));
  if (!cats.length) return;
  const r = range();
  if (!(await confirmBox({ title: "Delete " + cats.length + " categor" + (cats.length === 1 ? "y" : "ies") + "?",
    message: "Everything in those categories for " + periodLabel() + " moves to the recycle bin (restorable for 7 days)." + (isRange() ? " This covers the whole date range." : ""), okText: "Delete" }))) return;
  const btn = $("#smDelete", S.el); btn.disabled = true; btn.textContent = "Deleting…";
  let total = 0;
  try {
    for (const [k, coll, , , kind] of cats) {
      // For a multi-day range, fetch the whole span (not the 2 000-capped preview cache).
      const docs = isRange() ? await fetchRange(coll, r, 20000) : (S.data[k] || await fetchRange(coll, r));
      const rows = k === "notifications" ? docs.filter((x) => !isNotifNoise(x)) : docs;
      const entries = rows.map((d) => ({ coll, id: d.id, kind, data: d, label: coll, sub: fmtDateTime(d.time || 0) }));
      if (entries.length) { await binAndDelete(S.ctx.dev, entries); total += entries.length; }
    }
    [...S.ctx.cache.keys()].forEach((key) => S.ctx.cache.delete(key));   // counts changed everywhere
    toast("Moved " + total + " item" + (total === 1 ? "" : "s") + " to the recycle bin");
  } catch (e) { toast("Delete failed: " + e.message); }
  S.sel.clear(); load();
}

function exportSummary() {
  const r = range(), lines = [];
  lines.push("Family Safety — Summary");
  lines.push("Device: " + S.ctx.devName);
  lines.push("Period: " + periodLabel());
  lines.push("Generated: " + new Date().toLocaleString());
  lines.push("");
  for (const [k, , , label] of CATS) lines.push("  " + label + ": " + (S.counts[k] == null ? "—" : S.counts[k]));
  const ct = S.contacts || { added: [], changed: [], total: 0 };
  lines.push("  Contacts: " + ct.total + " total, " + ct.added.length + " added, " + ct.changed.length + " renamed");
  const text = lines.join("\n");
  const html = "<!doctype html><meta charset=utf-8><title>Family Safety Summary</title>" +
    "<body style='font:15px/1.6 system-ui;max-width:640px;margin:24px auto;padding:0 16px'>" +
    "<h1>Family Safety — Summary</h1><pre style='white-space:pre-wrap'>" + esc(text) + "</pre>";
  const blob = new Blob([html], { type: "text/html" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = "summary-" + dayKey(S.day) + (S.hour === "all" ? "" : "-" + S.hour + "h") + ".html"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("Summary exported");
}

// ---- AI written summary (Google Gemini, free tier; runs in the browser with the parent's own key) ----
const GEMINI_MODEL = "gemini-2.0-flash";

async function aiSummary() {
  let key = (localStorage.getItem("fsl_gemini_key") || "").trim();
  if (!key) {
    if (!(await confirmBox({ title: "Turn on AI summary?", danger: false, okText: "Continue",
      message: "This sends the child's messages, links and call info for this period to Google's free AI (Gemini) to write a short summary. Get a free key at aistudio.google.com → “Get API key”. The key is stored only in this browser." }))) return;
    const k = await promptBox({ title: "Paste your Google AI (Gemini) key", hint: "Free from aistudio.google.com. Stored only in this browser.", okText: "Save" });
    if (!k) return;
    key = k.trim(); localStorage.setItem("fsl_gemini_key", key);
  }
  const { el, close } = sheet("✨ AI summary — " + periodLabel(), loading("Gathering this period and asking the AI…"));
  try {
    const r = range();
    const [notifs, events, calls, appcalls, shots] = await Promise.all([
      fetchRange("notifications", r, 600), fetchRange("events", r, 400), fetchRange("callLogs", r, 150), fetchRange("appCalls", r, 150), fetchRange("screens", r, 1500),
    ]);
    const facts = dayFacts(notifs, events, calls, appcalls, shots);
    el.innerHTML = factsHtml(facts) + loading("Asking the AI to summarise…");
    let text = "";
    try { text = await callGemini(key, buildPrompt(notifs, events, calls, appcalls, facts)); }
    catch (e) { el.innerHTML = factsHtml(facts) + errorBox(e) + '<p class="muted small">The lists above are exact (no AI). If the key is wrong or out of free quota, <a href="#" id="aiReset">change it</a>.</p>';
      const rb = el.querySelector("#aiReset"); if (rb) rb.onclick = (ev) => { ev.preventDefault(); localStorage.removeItem("fsl_gemini_key"); close(); toast("Key cleared — tap AI summary again"); }; return; }
    el.innerHTML = '<div class="ai-out">' + mdLite(text) + "</div>" + factsHtml(facts) +
      '<div class="muted small" style="margin-top:12px">Written by Google Gemini from this period’s captured data — a quick read, not a replacement for the details. <a href="#" id="aiForget">Forget API key</a></div>';
    const fg = el.querySelector("#aiForget"); if (fg) fg.onclick = (e) => { e.preventDefault(); localStorage.removeItem("fsl_gemini_key"); toast("API key forgotten"); close(); };
  } catch (e) {
    el.innerHTML = errorBox(e) + '<p class="muted small">If the key is wrong or out of free quota, <a href="#" id="aiReset">change it</a>.</p>';
    const rb = el.querySelector("#aiReset"); if (rb) rb.onclick = (ev) => { ev.preventDefault(); localStorage.removeItem("fsl_gemini_key"); close(); toast("Key cleared — tap AI summary again"); };
  }
}

async function callGemini(key, prompt) {
  // Newer free models first; an older name that Google retired answers 404, so fall through.
  let res = null;
  for (const model of ["gemini-2.5-flash", "gemini-flash-latest", GEMINI_MODEL]) {
    const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key);
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });
    if (res.status !== 404) break;
  }
  if (!res.ok) throw new Error("Gemini " + res.status + ": " + (await res.text()).replace(/\s+/g, " ").slice(0, 160));
  const j = await res.json();
  const t = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map((p) => p.text || "").join("").trim();
  return t || "The AI returned no summary (the period may have little data).";
}

const WATCH_PKGS = { "com.google.android.youtube": "YouTube", "com.instagram.android": "Instagram", "com.zhiliaoapp.musically": "TikTok", "com.facebook.katana": "Facebook",
  "com.snapchat.android": "Snapchat", "com.netflix.mediaclient": "Netflix", "in.startv.hotstar": "Hotstar", "com.mxtech.videoplayer.ad": "MX Player", "com.amazon.avod.thirdpartyclient": "Prime Video" };

/** Exact per-day facts, computed here (no AI): what was watched, who messaged, who the child chatted
 *  with, calls and app calls, deleted messages. Shown as-is and also given to the AI. */
function dayFacts(notifs, events, calls, appcalls, shots) {
  const chats = notifs.filter((n) => (n.ms || CHAT_PKGS.has(n.package)) && !isNotifNoise(n));
  const by = (arr, f) => { const m = new Map(); arr.forEach((x) => { const k = f(x); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
  const received = by(chats.filter((n) => !isOutgoing(n) && !isDeletedText(n.text)), (n) => (n.group && n.sender ? n.sender + " (in " + notifConv(n).conv + ")" : notifConv(n).conv) + " · " + (APP_NAMES[n.package] || n.app || ""));
  const sentEv = events.filter((e) => e.type === "message" && e.dir === "out");
  const chattedWith = by([...chats.filter((n) => isOutgoing(n)), ...sentEv], (x) => (x.conv || notifConv(x).conv) + " · " + (APP_NAMES[x.package || x.pkg] || x.app || ""));
  // Watching: minutes estimated from screenshots of video/reel apps (one shot ≈ one capture interval).
  const watch = new Map();
  shots.forEach((s) => { const a = WATCH_PKGS[s.pkg]; if (a && (s.category === "video" || s.category === "reel" || s.category === "social")) { const k = a + (s.category === "reel" ? " (reels/shorts)" : ""); watch.set(k, (watch.get(k) || 0) + 1); } });
  const titles = events.filter((e) => WATCH_PKGS[e.pkg] && (e.type === "tap" || e.type === "link") && String(e.text || "").length > 12).slice(0, 40).map((e) => WATCH_PKGS[e.pkg] + ": " + String(e.text).slice(0, 90));
  const { orig } = matchDeleted(chats);
  const deleted = [...orig.entries()].map(([pid, o]) => { const p = chats.find((x) => x.id === pid); return { conv: notifConv(p).conv, app: APP_NAMES[p.package] || p.app, text: o ? o.text : null, out: isOutgoing(p) }; });
  const callRows = calls.map((c) => ({ who: c.name || c.number || "Unknown", t: c.type, d: c.duration || 0, del: c.deleted, time: c.time }));
  const appRows = appcalls.map((c) => ({ who: c.contact || "Unknown", t: c.direction || "", app: c.app || "", media: c.media, d: c.duration || 0, time: c.time }));
  return { received, chattedWith, watch: [...watch.entries()].sort((a, b) => b[1] - a[1]), titles, deleted, callRows, appRows };
}

function factsHtml(f) {
  const list = (arr, fmt, emptyTxt) => arr.length ? "<ul>" + arr.slice(0, 25).map((x) => "<li>" + fmt(x) + "</li>").join("") + "</ul>" : '<p class="muted small">' + emptyTxt + "</p>";
  return '<div class="facts">' +
    "<h4>📺 Watched</h4>" + list(f.watch, ([k, n]) => esc(k) + ' <span class="muted small">· ' + n + " screenshots</span>", "No video / reels apps captured.") +
    (f.titles.length ? '<details><summary class="muted small">Titles &amp; taps seen in those apps</summary>' + list(f.titles, esc, "") + "</details>" : "") +
    "<h4>💬 Messaged the child</h4>" + list(f.received, ([k, n]) => esc(k) + ' <span class="muted small">· ' + n + " messages</span>", "No incoming messages captured.") +
    "<h4>🗨️ Child chatted with</h4>" + list(f.chattedWith, ([k, n]) => esc(k) + ' <span class="muted small">· ' + n + " sent</span>", "No sent messages captured.") +
    "<h4>📞 Calls</h4>" + list(f.callRows, (c) => esc(c.who) + ' <span class="muted small">· ' + esc(c.t || "") + (c.d ? " · " + Math.round(c.d / 60) + " min" : "") + " · " + esc(fmtTime(c.time || 0)) + "</span>" + (c.del ? ' <span class="del-badge">🚫 deleted on phone</span>' : ""), "No phone calls.") +
    "<h4>📱 App calls</h4>" + list(f.appRows, (c) => esc(c.who) + ' <span class="muted small">· ' + esc(c.app) + " " + (c.media === "video" ? "video" : "voice") + " " + esc(c.t) + " · " + esc(fmtTime(c.time || 0)) + "</span>", "No WhatsApp / Instagram / other app calls.") +
    (f.deleted.length ? "<h4>🚫 Deleted messages</h4>" + list(f.deleted, (d) => '<span class="del-badge">🚫</span> ' + esc(d.conv) + " (" + esc(d.app || "") + (d.out ? ", deleted by the child" : "") + '): <span class="del-text">' + (d.text ? esc(d.text) : "original not captured") + "</span>", "") : "") +
    "</div>";
}
/** Tiny markdown: **bold**, "- " bullets and headings, safe (escaped first). */
function mdLite(t) {
  return esc(t).split("\n").map((l) => {
    l = l.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    if (/^#{1,4}\s/.test(l)) return "<h4>" + l.replace(/^#+\s/, "") + "</h4>";
    if (/^\s*[-*•]\s/.test(l)) return '<div class="li">• ' + l.replace(/^\s*[-*•]\s/, "") + "</div>";
    return l ? "<p>" + l + "</p>" : "";
  }).join("");
}

function buildPrompt(notifs, events, calls, appcalls, facts) {
  const chat = notifs.filter((n) => !isNotifNoise(n)).slice(0, 300)
    .map((n) => (isOutgoing(n) ? "child" : (n.sender || "someone")) + ": " + (n.text || n.title || "")).join("\n");
  const msgs = events.filter((e) => e.type === "message").slice(0, 120).map((e) => e.text).join("\n");
  const links = events.filter((e) => e.type === "link").slice(0, 80).map((e) => e.url).join("\n");
  const callL = calls.slice(0, 60).map((c) => (c.type || "call") + " " + (c.name || c.number || "")).join("\n");
  const appc = appcalls.slice(0, 40).map((c) => (c.app || "app") + " " + (c.direction || "") + " " + (c.contact || "")).join("\n");
  const f = facts || { watch: [], received: [], chattedWith: [], deleted: [], titles: [] };
  return "You are helping a parent review their child's phone activity for " + periodLabel() +
    ". Using ONLY the captured data below (never invent), write a short report with these headings, each 1-4 short bullet points:\n" +
    "## Overview (2 sentences)\n## What they watched (apps, kind of content / topics from the titles)\n## Who messaged them\n## Who they chatted with (and what about, in a few words)\n## Calls and app calls\n## Deleted messages (what was deleted, by whom)\n## Worth a look (unknown contacts, risky/adult links, scams, bullying, late-night use) — or 'Nothing concerning'.\n" +
    "Keep the original language of quoted messages (e.g. Telugu). Be calm and factual.\n\n" +
    "WATCHED (screenshots per app): " + f.watch.map(([k, n]) => k + " " + n).join(", ") + "\n" +
    (f.titles.length ? "TITLES/TAPS IN VIDEO APPS:\n" + f.titles.join("\n") + "\n" : "") +
    "MESSAGED BY: " + f.received.slice(0, 30).map(([k, n]) => k + " (" + n + ")").join("; ") + "\n" +
    "CHILD CHATTED WITH: " + f.chattedWith.slice(0, 30).map(([k, n]) => k + " (" + n + ")").join("; ") + "\n" +
    (f.deleted.length ? "DELETED MESSAGES: " + f.deleted.map((d) => d.conv + (d.out ? " [deleted by child]" : "") + ": " + (d.text || "(original not captured)")).join(" | ") + "\n" : "") + "\n" +
    (chat ? "CHAT MESSAGES:\n" + chat + "\n\n" : "") +
    (msgs ? "ON-SCREEN TEXT:\n" + msgs + "\n\n" : "") +
    (links ? "LINKS OPENED:\n" + links + "\n\n" : "") +
    (callL ? "PHONE CALLS:\n" + callL + "\n\n" : "") +
    (appc ? "APP CALLS:\n" + appc + "\n\n" : "");
}

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

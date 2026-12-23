import { sub, getDocs, query, where, orderBy, limit, startAfter, getCountFromServer } from "../fb.js";
import { countShotsRange, shotsRange } from "../shotstore.js";
import { $, esc, h, fmtTime, fmtTimeSec, fmtDay, fmtDateTime, fmtDur, fmtMin, dayKey, startOfDay, appEmoji, avatar, thumbSrc, fullSrc,
  notifConv, isNotifNoise, isOutgoing, CHAT_PKGS, APP_NAMES, numKey, loading, errorBox, toast, b64ToBytes } from "../util.js";
import { loadContacts } from "./contacts.js";
import { pickDate } from "../ui.js";
import { icon } from "../icons.js";

let S = null;
const PARTS = [["screens", "🖼️ Screenshots"], ["chats", "💬 Chats & notifications"], ["calls", "📞 Calls (incl. deleted)"],
  ["usage", "📱 App usage"], ["location", "📍 Locations"], ["contacts", "👥 Contacts"], ["media", "🎧 Audio & video list"]];

const pad = (n) => String(n).padStart(2, "0");
const toLocalInput = (ms) => { const d = new Date(ms); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()); };

export async function mount(view, ctx) {
  S = { ctx, el: null, data: null };
  S.el = h('<div><div class="page-h rep-controls"><h2>Export report</h2></div>' +
    '<div class="card rep-controls"><div class="grid2" style="gap:10px">' +
    '<div><div class="muted small" style="margin-bottom:4px">From</div><button type="button" class="fs-sel range-in" id="rpFrom"></button></div>' +
    '<div><div class="muted small" style="margin-bottom:4px">To</div><button type="button" class="fs-sel range-in" id="rpTo"></button></div></div>' +
    '<div class="chips" style="flex-wrap:wrap;margin:12px 0">' + PARTS.map(([k, l]) => '<label class="chip"><input type="checkbox" data-p="' + k + '" checked style="width:auto;margin:0"> ' + l + "</label>").join("") + "</div>" +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><button class="ghost small" id="rpToday">Today</button><button class="ghost small" id="rpYest">Yesterday</button>' +
    '<span class="sp" style="flex:1"></span><span class="muted small" id="rpEst"></span><button class="primary" id="rpBuild">Build report</button></div></div>' +
    '<div id="rpOut" style="margin-top:14px"></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  const label = (ms) => icon("calendar", 16) + "<span>" + esc(new Date(ms).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: "numeric" }) + " · " + fmtTime(ms)) + "</span>";
  const paint = () => { $("#rpFrom", S.el).innerHTML = label(S.from); $("#rpTo", S.el).innerHTML = label(S.to); };
  const setRange = (a, b) => { S.from = a; S.to = b; paint(); estimate(); };
  setRange(startOfDay(), Date.now());
  $("#rpToday", S.el).onclick = () => setRange(startOfDay(), Date.now());
  $("#rpYest", S.el).onclick = () => setRange(startOfDay() - 86400000, startOfDay() - 60000);
  const pick = (which) => async (e) => {
    let d = null;
    try { d = await pickDate(e.currentTarget, { value: new Date(S[which]), enableTime: true, maxDate: new Date(Date.now() + 60000) }); } catch (err) { toast(err.message); }
    if (!d || !S) return;
    S[which] = d.getTime(); paint(); estimate();
  };
  $("#rpFrom", S.el).onclick = pick("from");
  $("#rpTo", S.el).onclick = pick("to");
  $("#rpBuild", S.el).onclick = build;
}

function range() { return S.from && S.to && S.to > S.from ? { from: S.from, to: S.to } : null; }
const parts = () => new Set([...S.el.querySelectorAll("[data-p]:checked")].map((x) => x.dataset.p));

async function countRange(coll, r) {
  try { if (coll === "screens") return await countShotsRange(S.ctx.dev, r.from, r.to); return (await getCountFromServer(query(sub(S.ctx.dev, coll), where("time", ">=", r.from), where("time", "<", r.to)))).data().count; } catch (e) { return 0; }
}
async function estimate() {
  const r = range(), el = $("#rpEst", S.el); if (!r) { el.textContent = ""; return; }
  el.textContent = "Estimating…";
  const [a, b, c, d] = await Promise.all(["screens", "notifications", "locations", "callLogs"].map((k) => countRange(k, r)));
  if (S) el.textContent = "≈ " + (a + b + c + d + 60).toLocaleString() + " records to read";
}

async function fetchRange(coll, r, max = 20000) {
  if (coll === "screens") return shotsRange(S.ctx.dev, r.from, r.to, max);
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

async function build() {
  const r = range(); if (!r) { toast("Pick a valid From and To"); return; }
  const P = parts(), out = $("#rpOut", S.el), btn = $("#rpBuild", S.el), mine = S;
  btn.disabled = true; out.innerHTML = loading("Collecting data…");
  try {
    const dev = S.ctx.dev, D = { range: r, device: S.ctx.devName, generated: Date.now() };
    const jobs = [];
    if (P.has("screens")) jobs.push(fetchRange("screens", r).then((x) => { D.screens = x; }));
    if (P.has("chats")) jobs.push(fetchRange("notifications", r).then((x) => { D.notifs = x.filter((n) => !isNotifNoise(n)); }));
    if (P.has("calls")) {
      jobs.push(fetchRange("callLogs", r).then((x) => { D.calls = x; }));
      jobs.push(fetchRange("appCalls", r).then((x) => { D.appCalls = x; }));
      jobs.push(getDocs(query(sub(dev, "callLogs"), where("deleted", "==", true), limit(1000)))
        .then((s) => { D.deletedCalls = s.docs.map((d) => d.data()).filter((c) => (c.deletedAt || c.time) >= r.from && (c.deletedAt || c.time) < r.to); }));
    }
    if (P.has("location")) jobs.push(fetchRange("locations", r, 8000).then((x) => { D.locations = x; }));
    if (P.has("media")) jobs.push(fetchRange("media", r).then((x) => { D.media = x; }));
    if (P.has("contacts")) jobs.push(loadContacts(S.ctx).then((x) => { D.contacts = x; }));
    if (P.has("usage")) jobs.push(loadUsage(r).then((x) => { D.usage = x; }));
    await Promise.all(jobs);
    if (S !== mine) return;
    S.data = D;
    out.innerHTML = '<div class="card rep-controls" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><b>Report ready</b><span class="sp" style="flex:1"></span>' +
      '<button class="primary" id="rpZip">⤓ Download ZIP</button><button id="rpPdf">🖨️ Save as PDF</button></div><div id="rpDoc"></div>';
    $("#rpDoc", out).innerHTML = reportHtml(D, (s) => fullSrc(s) || thumbSrc(s));
    $("#rpPdf", out).onclick = () => window.print();
    $("#rpZip", out).onclick = (e) => downloadZip(e.target);
  } catch (e) { out.innerHTML = errorBox(e); }
  btn.disabled = false;
}

async function loadUsage(r) {
  const days = []; for (let d = startOfDay(r.from); d < r.to; d += 86400000) days.push(d);
  const out = [];
  for (const day of days.slice(0, 31)) {
    const snap = await getDocs(query(sub(S.ctx.dev, "activity"), where("time", "<", Math.min(day + 86400000, r.to + 3600000)), orderBy("time", "desc"), limit(1)));
    if (!snap.empty) { const d = snap.docs[0].data(); if (!d.dayStart || Math.abs(d.dayStart - day) < 3 * 3600000) out.push({ day, ...d }); }
  }
  return out;
}

// ---------- the report itself (same markup is used on screen and inside the ZIP) ----------
function stays(points) {
  const R = 6371000, rad = (d) => d * Math.PI / 180;
  const dist = (a, b) => { const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]); const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.min(1, Math.sqrt(s))); };
  const out = []; let c = null;
  const flush = () => { if (c && c.end - c.start >= 600000) out.push({ lat: c.la / c.n, lng: c.ln / c.n, start: c.start, end: c.end }); };
  for (const p of points) {
    if (p.lat == null) continue;
    if (c && dist([c.la / c.n, c.ln / c.n], [p.lat, p.lng]) <= 150) { c.la += p.lat; c.ln += p.lng; c.n++; c.end = p.time; }
    else { flush(); c = { la: p.lat, ln: p.lng, n: 1, start: p.time, end: p.time }; }
  }
  flush(); return out;
}

function chatGroups(notifs) {
  const m = new Map();
  for (const nf of notifs) {
    const chat = nf.ms || CHAT_PKGS.has(nf.package);
    const c = chat ? notifConv(nf) : { key: "other|" + (nf.package || nf.app), conv: nf.app || nf.package || "App" };
    if (!m.has(c.key)) m.set(c.key, { name: c.conv, pkg: nf.package, app: APP_NAMES[nf.package] || nf.app || "", chat, msgs: [] });
    m.get(c.key).msgs.push(nf);
  }
  return [...m.values()].map((g) => ({ ...g, msgs: g.msgs.sort((a, b) => (a.time || 0) - (b.time || 0)) })).sort((a, b) => b.msgs.length - a.msgs.length);
}

function rangeText(r) {
  const a = new Date(r.from), b = new Date(r.to);
  const sameDay = dayKey(r.from) === dayKey(r.to - 1);
  const day = (d) => d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  return sameDay ? day(a) + ", " + fmtTime(r.from) + " – " + fmtTime(r.to) : day(a) + " " + fmtTime(r.from) + " – " + day(b) + " " + fmtTime(r.to);
}

export function reportHtml(D, imgSrc) {
  const sec = (icon, title, n, body) => '<section class="rep-sec"><h2>' + icon + " " + esc(title) + (n != null ? ' <span class="badge">' + n + "</span>" : "") + "</h2>" + body + "</section>";
  let html = '<div class="report"><header class="rep-head"><h1>Report for ' + esc(rangeText(D.range)) + " — " + esc(D.device) + "</h1>" +
    '<div class="muted small">Generated ' + esc(fmtDateTime(D.generated)) + "</div></header>";
  const groups = D.notifs ? chatGroups(D.notifs) : [];
  const chats = groups.filter((g) => g.chat), other = groups.filter((g) => !g.chat);
  const inMsgs = chats.reduce((a, g) => a + g.msgs.filter((m) => !isOutgoing(m)).length, 0), outMsgs = chats.reduce((a, g) => a + g.msgs.filter(isOutgoing).length, 0);
  const st = D.locations ? stays(D.locations) : [];
  const screen = D.usage ? D.usage.reduce((a, u) => a + (u.apps || []).reduce((b, x) => b + (x.minutes || 0), 0), 0) : null;
  const tiles = [["🖼️", D.screens && D.screens.length, "Screenshots"], ["💬", D.notifs && inMsgs, "Messages received"], ["↗", D.notifs && outMsgs, "Replies sent"],
    ["📞", D.calls && D.calls.length, "Phone calls"], ["📱", D.appCalls && D.appCalls.length, "App calls"], ["✕", D.calls && D.calls.filter((c) => c.type === "missed").length, "Missed"],
    ["🗑️", D.deletedCalls && D.deletedCalls.length, "Calls deleted on phone"], ["⏱️", screen != null ? fmtMin(screen) : null, "Screen time"], ["📍", D.locations && st.length, "Places stayed"]]
    .filter((t) => t[1] != null);
  html += '<div class="tiles">' + tiles.map(([i, n, l]) => '<div class="tile" style="cursor:default"><div class="tic">' + i + '</div><div class="n">' + n + '</div><div class="l">' + l + "</div></div>").join("") + "</div>";

  if (D.screens) {
    const byHour = new Map();
    D.screens.forEach((s) => { const k = new Date(s.time).setMinutes(0, 0, 0); if (!byHour.has(k)) byHour.set(k, []); byHour.get(k).push(s); });
    const blocks = [...byHour.entries()].map(([k, list]) => {
      const d = new Date(k);
      return '<div class="shot-hour" data-date="' + dayKey(k) + '" data-hour="' + d.getHours() + '">' +
        '<h3 class="rep-h3">' + esc(fmtDay(k) + ", " + d.toLocaleTimeString([], { hour: "numeric" })) +
        ' <span class="muted small">' + list.length + '</span></h3><div class="shots">' +
        list.map((s) => { const src = imgSrc(s), pk = s.pkg || "", an = pk ? (APP_NAMES[pk] || pk) : "";
          return '<a class="shot" style="cursor:zoom-in"' + (src ? ' href="' + esc(src) + '" target="_blank" data-full="' + esc(src) + '"' : "") +
            ' data-time="' + (s.time || 0) + '" data-pkg="' + esc(pk) + '" data-app="' + esc(an) + '">' +
            (src ? '<img class="ok" loading="lazy" src="' + esc(src) + '">' : '<div class="gone"><span>🗑️</span>Image deleted</div>') +
            '<div class="cap"><span>' + esc(fmtTimeSec(s.time)) + "</span><span>" + (pk ? appEmoji(pk) : "") + "</span></div></a>"; }).join("") +
        "</div></div>";
    }).join("");
    html += sec("🖼️", "Screenshots", D.screens.length, blocks || '<p class="muted">None.</p>');
  }
  if (D.notifs) {
    html += sec("💬", "Chats", chats.length, chats.map((g) => '<div class="card rep-chat"><div class="thread-h" style="padding:0 0 8px">' + avatar(g.name, 30) + "<div><b>" + esc(g.name) + '</b><div class="muted small">' +
      appEmoji(g.pkg) + " " + esc(g.app) + " · " + g.msgs.length + ' messages</div></div></div><div class="thread-b" style="padding:0">' +
      g.msgs.map((m) => '<div class="msg' + (isOutgoing(m) ? " out" : "") + '">' + (m.group && !isOutgoing(m) && m.sender ? '<div class="who">' + esc(m.sender) + "</div>" : "") + esc(m.text || "") +
        '<div class="at">' + esc(fmtDateTime(m.time)) + "</div></div>").join("") + "</div></div>").join("") || '<p class="muted">No chat messages.</p>');
    html += sec("🔔", "Other notifications", other.reduce((a, g) => a + g.msgs.length, 0), other.map((g) => "<h3 class=\"rep-h3\">" + appEmoji(g.pkg) + " " + esc(g.name) + "</h3>" +
      g.msgs.map((m) => '<div class="row"><div class="grow"><div class="t1">' + esc(m.title || "") + '</div><div class="t2" style="white-space:normal">' + esc(m.text || "") + '</div></div><div class="r">' + esc(fmtDateTime(m.time)) + "</div></div>").join("")).join("") || '<p class="muted">None.</p>');
  }
  if (D.calls) {
    const name = (c) => c.name || (D.contacts || []).find((x) => (x.numbers || []).some((n) => numKey(n) === numKey(c.number)))?.displayName || "";
    const row = (c) => "<tr" + (c.deleted ? ' class="del"' : "") + "><td>" + esc(fmtDateTime(c.time)) + "</td><td>" + esc(name(c) || "—") + "</td><td>" + esc(c.number || "") + "</td><td>" + esc(c.type || "") +
      "</td><td>" + esc(c.type === "missed" ? "—" : fmtDur(c.duration)) + "</td><td>" + (c.deleted ? "🗑️ " + esc(c.deletedAt ? fmtDateTime(c.deletedAt) : "yes") : "") + "</td></tr>";
    html += sec("📞", "Phone calls", D.calls.length, D.calls.length ? '<div class="rep-table"><table><tr><th>When</th><th>Name</th><th>Number</th><th>Type</th><th>Duration</th><th>Deleted on phone</th></tr>' + D.calls.map(row).join("") + "</table></div>" : '<p class="muted">None.</p>');
    html += sec("📱", "App calls", D.appCalls.length, D.appCalls.length ? '<div class="rep-table"><table><tr><th>When</th><th>App</th><th>Contact</th><th>Type</th><th>Direction</th><th>Duration</th></tr>' +
      D.appCalls.map((c) => "<tr><td>" + esc(fmtDateTime(c.time)) + "</td><td>" + esc(c.app || "") + "</td><td>" + esc(c.contact || "") + "</td><td>" + (c.media === "video" ? "Video" : "Voice") + "</td><td>" + esc(c.direction || "") + "</td><td>" + esc(c.duration ? fmtDur(c.duration) : "—") + "</td></tr>").join("") + "</table></div>" : '<p class="muted">None.</p>');
    html += sec("🗑️", "Calls deleted on the phone", D.deletedCalls.length, D.deletedCalls.length ? '<div class="rep-table"><table><tr><th>Call time</th><th>Name</th><th>Number</th><th>Type</th><th>Deleted at</th></tr>' +
      D.deletedCalls.map((c) => "<tr class=\"del\"><td>" + esc(fmtDateTime(c.time)) + "</td><td>" + esc(name(c) || "—") + "</td><td>" + esc(c.number || "") + "</td><td>" + esc(c.type || "") + "</td><td>" + esc(c.deletedAt ? fmtDateTime(c.deletedAt) : "—") + "</td></tr>").join("") + "</table></div>" : '<p class="muted">No calls were deleted in this period.</p>');
  }
  if (D.usage) {
    html += sec("📱", "App usage", null, D.usage.map((u) => {
      const apps = (u.apps || []).filter((a) => a.minutes > 0), max = Math.max(1, ...apps.map((a) => a.minutes));
      const sess = (u.sessions || []).filter((s) => s.end > D.range.from && s.start < D.range.to).sort((a, b) => a.start - b.start);
      return '<h3 class="rep-h3">' + esc(fmtDay(u.day)) + " · " + esc(fmtMin(apps.reduce((a, x) => a + x.minutes, 0))) + '</h3><div class="grid2"><div>' +
        apps.map((a) => '<div style="margin:6px 0"><div style="display:flex;justify-content:space-between"><span>' + appEmoji(a.package) + " " + esc(a.app) + '</span><span class="muted small">' + esc(fmtMin(a.minutes)) + '</span></div><div class="bar"><span style="width:' + Math.round(a.minutes / max * 100) + '%"></span></div></div>').join("") +
        "</div><div>" + sess.map((s) => '<div class="row"><span class="call-ic">' + appEmoji(s.package) + '</span><div class="grow"><div class="t1">' + esc(s.app) + '</div><div class="t2">' + esc(fmtTime(s.start) + " – " + fmtTime(s.end)) + '</div></div><div class="r">' + esc(fmtMin(s.minutes)) + "</div></div>").join("") + "</div></div>";
    }).join("") || '<p class="muted">No usage recorded.</p>');
  }
  if (D.locations) {
    html += sec("📍", "Places stayed (10+ minutes)", st.length, (st.length ? st.map((p) => '<div class="row"><span class="call-ic">📍</span><div class="grow"><div class="t1">' + esc(fmtDateTime(p.start) + " – " + fmtTime(p.end)) +
      '</div><div class="t2">' + p.lat.toFixed(5) + ", " + p.lng.toFixed(5) + '</div></div><a class="r" target="_blank" href="https://www.google.com/maps?q=' + p.lat + "," + p.lng + '">Map ›</a></div>').join("") : '<p class="muted">No stops of 10+ minutes.</p>') +
      '<p class="muted small">' + D.locations.length + " location points recorded in this period.</p>");
  }
  if (D.contacts) {
    const fresh = D.contacts.filter((c) => c.firstSeen >= D.range.from && c.firstSeen < D.range.to);
    html += sec("👥", "Contacts", D.contacts.length, (fresh.length ? '<p><b>Added in this period:</b> ' + fresh.map((c) => esc(c.displayName)).join(", ") + "</p>" : "") +
      '<div class="rep-table"><table><tr><th>Name</th><th>Numbers</th><th>First seen</th></tr>' + D.contacts.map((c) => "<tr><td>" + esc(c.displayName || "") + "</td><td>" + esc((c.numbers || []).join(", ")) + "</td><td>" + esc(c.firstSeen ? fmtDateTime(c.firstSeen) : "") + "</td></tr>").join("") + "</table></div>");
  }
  if (D.media) {
    html += sec("🎧", "Audio & video", D.media.length, D.media.length ? D.media.map((m) => '<div class="row"><span class="call-ic">' + (m.kind === "video" ? "🎬" : "🎧") + '</span><div class="grow"><div class="t1">' + esc(m.fileName || "") +
      '</div><div class="t2">' + esc((m.app || "") + " · " + fmtDateTime(m.time)) + "</div></div></div>").join("") : '<p class="muted">None.</p>');
  }
  return html + "</div>";
}

// ---------- standalone report enhancements (only injected into the ZIP's report.html) ----------
// Adds: a section jump-bar, Day/Hour/App filters for screenshots, and a full image viewer
// (swipe, zoom, rotate, download, keyboard) so screenshots no longer open in a new tab.
const REPORT_ENHANCE_CSS = `
.toc{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}
.toc a{font-size:13px;text-decoration:none;color:var(--text,#e6edf3);padding:5px 11px;border-radius:999px;background:var(--panel,#121820);border:1px solid var(--line,#1f2a37)}
.toc a:hover{border-color:var(--accent,#3b82f6)}
.rf-bar{position:sticky;top:0;z-index:30;display:flex;gap:10px;flex-wrap:wrap;align-items:center;padding:10px 12px;margin:4px 0 14px;background:var(--panel,#121820);border:1px solid var(--line,#1f2a37);border-radius:12px}
.rf-bar label{font:inherit;color:var(--muted,#8aa0b2);display:flex;align-items:center;gap:6px}
.rf-bar select{font:inherit;padding:6px 8px;border-radius:8px;background:var(--panel-2,#0e141b);color:var(--text,#e6edf3);border:1px solid var(--line,#1f2a37)}
.rf-count{margin-left:auto;color:var(--muted,#8aa0b2);font-size:13px}
.shot-hour.hide,.shot.hide{display:none!important}
.rv{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.93);display:flex;flex-direction:column;touch-action:none;user-select:none;-webkit-user-select:none}
.rv.hide{display:none}
.rv-top{display:flex;align-items:center;gap:8px;padding:10px 14px;color:#fff}
.rv-cap{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.92;font-size:14px}
.rv-top button,.rv-nav button{cursor:pointer;background:rgba(255,255,255,.12);color:#fff;border:0;border-radius:9px;width:40px;height:40px;font-size:18px;line-height:1;display:grid;place-items:center}
.rv-top button:hover,.rv-nav button:hover{background:rgba(255,255,255,.26)}
.rv-stage{flex:1;position:relative;overflow:hidden;display:grid;place-items:center}
.rv-stage img{max-width:100%;max-height:100%;transform-origin:center center;will-change:transform;-webkit-user-drag:none;cursor:zoom-in}
.rv-stage img.zoomed{cursor:grab}
.rv-nav{position:absolute;inset:0;display:flex;align-items:center;justify-content:space-between;padding:0 10px;pointer-events:none}
.rv-nav button{pointer-events:auto;width:48px;height:48px;font-size:24px;border-radius:50%}
.rv-count{position:absolute;bottom:14px;left:50%;transform:translateX(-50%);color:#fff;font-size:13px;background:rgba(0,0,0,.5);padding:4px 11px;border-radius:999px}
@media print{.toc,.rf-bar,.rv{display:none!important}}
`;
const REPORT_ENHANCE_JS = `(function(){
  var report=document.querySelector('.report'); if(!report) return;
  var secs=[].slice.call(document.querySelectorAll('.rep-sec'));
  if(secs.length>1){
    var toc=document.createElement('div'); toc.className='toc';
    secs.forEach(function(s,i){ var h=s.querySelector('h2'); if(!h) return; if(!s.id) s.id='sec'+i;
      var a=document.createElement('a'); a.href='#'+s.id; a.textContent=h.textContent.replace(/\\s+/g,' ').trim(); toc.appendChild(a); });
    var head=report.querySelector('.rep-head');
    if(head&&head.nextSibling) report.insertBefore(toc, head.nextSibling); else report.insertBefore(toc, report.firstChild);
  }
  var hourBlocks=[].slice.call(document.querySelectorAll('.shot-hour'));
  if(hourBlocks.length){
    var daysMap={}, appsMap={};
    hourBlocks.forEach(function(b){ daysMap[b.getAttribute('data-date')]=true; });
    [].slice.call(document.querySelectorAll('.shot')).forEach(function(s){ var a=s.getAttribute('data-app'); if(a) appsMap[a]=true; });
    var days=Object.keys(daysMap).sort(), apps=Object.keys(appsMap).sort();
    var dayLabel=function(k){ var p=k.split('-'); var d=new Date(+p[0],+p[1]-1,+p[2]); return d.toLocaleDateString([],{weekday:'short',day:'numeric',month:'short'}); };
    var hourLabel=function(h){ var d=new Date(); d.setHours(+h,0,0,0); return d.toLocaleTimeString([],{hour:'numeric'}); };
    var opt=function(v,l){ return '<option value="'+v+'">'+l+'</option>'; };
    var bar=document.createElement('div'); bar.className='rf-bar';
    bar.innerHTML='<label>Day <select id="rfDay"><option value="">All days</option>'+days.map(function(d){return opt(d,dayLabel(d));}).join('')+'</select></label>'+
      '<label>Hour <select id="rfHour"><option value="">All hours</option></select></label>'+
      (apps.length>1?'<label>App <select id="rfApp"><option value="">All apps</option>'+apps.map(function(a){return opt(a,a);}).join('')+'</select></label>':'')+
      '<span class="rf-count" id="rfCount"></span>';
    var shotSec=hourBlocks[0].closest('.rep-sec');
    if(shotSec){ var h2=shotSec.querySelector('h2'); shotSec.insertBefore(bar, h2.nextSibling); }
    var selDay=bar.querySelector('#rfDay'), selHour=bar.querySelector('#rfHour'), selApp=bar.querySelector('#rfApp'), count=bar.querySelector('#rfCount');
    function hoursFor(day){ var set={}; hourBlocks.forEach(function(b){ if(!day||b.getAttribute('data-date')===day) set[b.getAttribute('data-hour')]=true; }); return Object.keys(set).sort(function(a,b){return a-b;}); }
    function fillHours(){ var cur=selHour.value, hs=hoursFor(selDay.value); selHour.innerHTML='<option value="">All hours</option>'+hs.map(function(h){return opt(h,hourLabel(h));}).join(''); if(hs.indexOf(cur)>=0) selHour.value=cur; }
    function apply(){ var day=selDay.value, hour=selHour.value, app=selApp?selApp.value:'', vis=0;
      hourBlocks.forEach(function(b){ var okD=!day||b.getAttribute('data-date')===day, okH=!hour||b.getAttribute('data-hour')===hour, any=false;
        [].slice.call(b.querySelectorAll('.shot')).forEach(function(s){ var okA=!app||s.getAttribute('data-app')===app, show=okD&&okH&&okA; s.classList.toggle('hide',!show); if(show){any=true;vis++;} });
        b.classList.toggle('hide', !(okD&&okH&&any)); });
      count.textContent=vis+' screenshot'+(vis===1?'':'s'); }
    selDay.onchange=function(){ fillHours(); apply(); }; selHour.onchange=apply; if(selApp) selApp.onchange=apply;
    fillHours(); apply();
  }
  var list=[], idx=0, scale=1, rot=0, tx=0, ty=0;
  var ov=document.createElement('div'); ov.className='rv hide';
  ov.innerHTML='<div class="rv-top"><span class="rv-cap" id="rvCap"></span>'+
    '<button data-a="zout" title="Zoom out">\\u2212</button><button data-a="zin" title="Zoom in">+</button>'+
    '<button data-a="rot" title="Rotate">\\u21bb</button><button data-a="dl" title="Download">\\u2193</button><button data-a="close" title="Close">\\u2715</button></div>'+
    '<div class="rv-stage" id="rvStage"><img id="rvImg" alt=""><div class="rv-nav"><button data-a="prev">\\u2039</button><button data-a="next">\\u203a</button></div><div class="rv-count" id="rvCount"></div></div>';
  document.body.appendChild(ov);
  var img=ov.querySelector('#rvImg'), cap=ov.querySelector('#rvCap'), counter=ov.querySelector('#rvCount'), stage=ov.querySelector('#rvStage');
  function visibleShots(){ return [].slice.call(document.querySelectorAll('.shot[data-full]')).filter(function(s){ var hh=s.closest('.shot-hour'); return !s.classList.contains('hide')&&!(hh&&hh.classList.contains('hide')); }); }
  function fmt(ms){ ms=+ms; return ms?new Date(ms).toLocaleString():''; }
  function setT(){ img.style.transform='translate('+tx+'px,'+ty+'px) scale('+scale+') rotate('+rot+'deg)'; img.classList.toggle('zoomed',scale>1); }
  function show(i){ if(!list.length) return; if(i<0)i=list.length-1; if(i>=list.length)i=0; idx=i; var el=list[idx]; scale=1;rot=0;tx=0;ty=0;
    img.src=el.getAttribute('data-full'); var app=el.getAttribute('data-app')||''; cap.textContent=fmt(el.getAttribute('data-time'))+(app?'  \\u00b7  '+app:'');
    counter.textContent=(idx+1)+' / '+list.length; setT(); }
  function open(target){ list=visibleShots(); var i=list.indexOf(target); if(i<0)i=0; ov.classList.remove('hide'); document.body.style.overflow='hidden'; show(i); }
  function close(){ ov.classList.add('hide'); document.body.style.overflow=''; img.src=''; }
  document.addEventListener('click', function(e){ var a=e.target.closest?e.target.closest('.shot[data-full]'):null; if(a){ e.preventDefault(); open(a); } });
  ov.addEventListener('click', function(e){ var b=e.target.closest?e.target.closest('[data-a]'):null;
    if(b){ var a=b.getAttribute('data-a'); e.stopPropagation();
      if(a==='close')close(); else if(a==='prev')show(idx-1); else if(a==='next')show(idx+1);
      else if(a==='zin'){scale=Math.min(6,scale+0.4);setT();} else if(a==='zout'){scale=Math.max(1,scale-0.4);if(scale===1){tx=0;ty=0;}setT();}
      else if(a==='rot'){rot=(rot+90)%360;setT();} else if(a==='dl'){var l=document.createElement('a');l.href=img.src;l.download='';l.click();}
      return; }
    if(e.target===stage||e.target===ov) close(); });
  stage.addEventListener('wheel', function(e){ if(ov.classList.contains('hide'))return; e.preventDefault(); scale=Math.min(6,Math.max(1,scale+(e.deltaY<0?0.3:-0.3))); if(scale===1){tx=0;ty=0;} setT(); }, {passive:false});
  img.addEventListener('dblclick', function(){ scale=scale>1?1:2.5; if(scale===1){tx=0;ty=0;} setT(); });
  document.addEventListener('keydown', function(e){ if(ov.classList.contains('hide'))return;
    if(e.key==='Escape')close(); else if(e.key==='ArrowLeft')show(idx-1); else if(e.key==='ArrowRight')show(idx+1);
    else if(e.key==='+'||e.key==='='){scale=Math.min(6,scale+0.4);setT();} else if(e.key==='-'){scale=Math.max(1,scale-0.4);if(scale===1){tx=0;ty=0;}setT();}
    else if(e.key==='0'){scale=1;tx=0;ty=0;rot=0;setT();} });
  var t={};
  function dist(ts){ var a=ts[0],b=ts[1]; return Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY); }
  stage.addEventListener('touchstart', function(e){ if(e.touches.length===1){t.x=e.touches[0].clientX;t.y=e.touches[0].clientY;t.sx=tx;t.sy=ty;t.pinch=false;} else if(e.touches.length===2){t.pinch=true;t.d=dist(e.touches);t.s0=scale;} }, {passive:true});
  stage.addEventListener('touchmove', function(e){ if(t.pinch&&e.touches.length===2){ scale=Math.min(6,Math.max(1,t.s0*(dist(e.touches)/t.d))); setT(); } else if(e.touches.length===1&&scale>1){ tx=t.sx+(e.touches[0].clientX-t.x); ty=t.sy+(e.touches[0].clientY-t.y); setT(); } }, {passive:true});
  stage.addEventListener('touchend', function(e){ if(t.pinch){ if(scale===1){tx=0;ty=0;setT();} t.pinch=false; return; } if(scale>1)return; var dx=e.changedTouches[0].clientX-t.x; if(Math.abs(dx)>50){ show(dx<0?idx+1:idx-1); } }, {passive:true});
})();`;

// ---------- ZIP download (offline report + images + raw data) ----------
let jszipP = null;
const loadJSZip = () => jszipP || (jszipP = new Promise((res, rej) => { const s = document.createElement("script"); s.src = "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"; s.onload = res; s.onerror = () => { jszipP = null; rej(new Error("ZIP library failed to load")); }; document.head.appendChild(s); }));

const csv = (rows, cols) => [cols.join(",")].concat(rows.map((r) => cols.map((c) => '"' + String(r[c] ?? "").replace(/"/g, '""') + '"').join(","))).join("\n");

async function downloadZip(btn) {
  const D = S.data; btn.disabled = true; const label = btn.textContent;
  try {
    await loadJSZip();
    const zip = new window.JSZip(), files = new Map();
    let i = 0;
    for (const s of D.screens || []) {
      btn.textContent = "Images " + (++i) + "/" + D.screens.length;
      const src = fullSrc(s) || thumbSrc(s); if (!src) continue;
      try {
        const r = await fetch(src);   // works for CDN URLs and every kind of data: URI
        if (!r.ok) continue;
        const blob = await r.blob(), t = blob.type || "";
        const ext = t.includes("webp") ? "webp" : t.includes("png") ? "png" : t.includes("svg") ? "svg" : t.includes("avif") ? "avif" : "jpg";
        const name = "screenshots/" + dayKey(s.time) + "_" + new Date(s.time).toTimeString().slice(0, 8).replace(/:/g, "-") + "_" + s.id.slice(0, 5) + "." + ext;
        zip.file(name, blob);
        files.set(s.id, name);
      } catch (e) {}
    }
    btn.textContent = "Packing…";
    let css = ""; try { css = await (await fetch("styles.css")).text(); } catch (e) {}
    const body = reportHtml(D, (s) => files.get(s.id) || "");
    zip.file("report.html", '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Report — ' + esc(D.device) +
      "</title><style>" + css + "body{overflow:auto;padding:16px}" + REPORT_ENHANCE_CSS + "</style></head><body>" + body +
      "<script>" + REPORT_ENHANCE_JS + "<\/script></body></html>");
    if (D.calls) zip.file("data/phone_calls.csv", csv(D.calls.map((c) => ({ ...c, time: new Date(c.time).toLocaleString(), deletedAt: c.deletedAt ? new Date(c.deletedAt).toLocaleString() : "" })), ["time", "name", "number", "type", "duration", "deleted", "deletedAt"]));
    if (D.appCalls) zip.file("data/app_calls.csv", csv(D.appCalls.map((c) => ({ ...c, time: new Date(c.time).toLocaleString() })), ["time", "app", "contact", "media", "direction", "duration"]));
    if (D.notifs) zip.file("data/messages.csv", csv(D.notifs.map((n) => ({ time: new Date(n.time).toLocaleString(), app: n.app, conversation: n.conv || n.title, sender: n.sender, direction: isOutgoing(n) ? "sent" : "received", text: n.text })), ["time", "app", "conversation", "sender", "direction", "text"]));
    if (D.locations) zip.file("data/locations.csv", csv(D.locations.map((l) => ({ time: new Date(l.time).toLocaleString(), lat: l.lat, lng: l.lng, accuracy: l.accuracy })), ["time", "lat", "lng", "accuracy"]));
    if (D.contacts) zip.file("data/contacts.csv", csv(D.contacts.map((c) => ({ name: c.displayName, numbers: (c.numbers || []).join(" / "), firstSeen: c.firstSeen ? new Date(c.firstSeen).toLocaleString() : "" })), ["name", "numbers", "firstSeen"]));
    zip.file("data/report.json", JSON.stringify(D, null, 1));
    const blob = await zip.generateAsync({ type: "blob" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = "Report_" + D.device.replace(/\W+/g, "_") + "_" + dayKey(D.range.from) + ".zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast("Report downloaded");
  } catch (e) { toast("ZIP failed: " + e.message); }
  btn.disabled = false; btn.textContent = label;
}

export function unmount() { S = null; }

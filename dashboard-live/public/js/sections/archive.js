// "Archive" — days the daily job moved to Google Drive (older than 7 days). Open any day to see its
// screenshots, chats, links & text, other notifications and locations exactly as they were.
import { $, esc, h, avatar, appEmoji, APP_NAMES, CHAT_PKGS, fmtTime, fmtTimeSec, fmtDay, fmtDateTime, timeAgo, loading, empty, errorBox, toast,
  imageLightbox, notifConv, isOutgoing, isNotifNoise, isDeletedText, matchDeleted, delBadge } from "../util.js";
import { archiveIndex, openArchivedDay, forgetDrive } from "../archive.js";
import { expand } from "../evstore.js";
import { expandShot } from "../shotstore.js";
import { icon } from "../icons.js";

let S = null;
const mb = (b) => ((b || 0) / 1048576).toFixed(1) + " MB";

export async function mount(view, ctx) {
  S = { ctx, el: null, idx: null, open: null, tab: "screens" };
  S.el = h('<div><div class="page-h"><h2>Archive</h2><span class="sp"></span><button class="small ghost" id="arForget" title="Sign out of Google Drive in this browser">Disconnect Drive</button></div>' +
    '<p class="muted small" style="margin:-6px 0 12px">Every day older than 7 days is moved automatically to your Google Drive (folder “FamilySafety Archive”), so the free database never fills up and uploading never stops. ⭐ important items stay here. Open a day to see it exactly as it was.</p>' +
    '<div id="arBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  $("#arForget", S.el).onclick = () => { forgetDrive(); toast("Google Drive disconnected in this browser"); };
  try { S.idx = await archiveIndex(ctx.dev); } catch (e) { $("#arBody", S.el).innerHTML = errorBox(e); return; }
  const want = ctx.cache.get("archiveDay"); if (want) { ctx.cache.delete("archiveDay"); const e = S.idx.days.find((d) => d.day === want); if (e) return openDay(e); }
  renderList();
}

function renderList() {
  const body = $("#arBody", S.el), dv = S.ctx.device || {};
  if (!S.idx.days.length) {
    body.innerHTML = empty("🗄️", dv.archiveLastRun ? "Nothing archived yet — days are archived once they are older than 7 days." :
      "The archive isn't set up yet. Follow archive/SETUP.md (Google Drive + GitHub, about 15 minutes, free).");
    return;
  }
  const total = S.idx.days.reduce((a, d) => a + (d.bytes || 0), 0);
  body.innerHTML = '<div class="card"><div class="muted small" style="margin-bottom:8px">' + S.idx.days.length + " days · " + mb(total) + " on Google Drive" +
    (dv.archiveLastRun ? " · last run " + esc(timeAgo(dv.archiveLastRun)) : "") + "</div>" +
    S.idx.days.map((d) => { const c = d.counts || {};
      return '<div class="row tap" data-day="' + esc(d.day) + '"><span class="call-ic">🗄️</span><div class="grow"><div class="t1">' + esc(fmtDay(new Date(d.day + "T12:00:00").getTime())) + "</div>" +
        '<div class="t2">' + [c.screens ? c.screens + " screenshots" : "", c.notifications ? c.notifications + " messages/notifications" : "", c.events ? c.events + " text captures" : "", c.locations ? c.locations + " locations" : ""].filter(Boolean).join(" · ") +
        "</div></div><div class=\"r\">" + mb(d.bytes) + "</div></div>"; }).join("") + "</div>";
  body.onclick = (e) => { const r = e.target.closest("[data-day]"); if (r) openDay(S.idx.days.find((d) => d.day === r.dataset.day)); };
}

async function openDay(entry) {
  const body = $("#arBody", S.el);
  body.innerHTML = loading("Opening " + entry.day + "…");
  try {
    S.open = await openArchivedDay(S.ctx.dev, entry, S.idx.clientId, (m) => { const l = body.querySelector(".loading"); if (l) l.lastChild.textContent = m; });
  } catch (e) {
    body.innerHTML = errorBox(e) + '<div style="text-align:center"><button class="primary" id="arRetry">Connect Google Drive &amp; open</button> <button class="ghost" id="arBack">Back</button></div>';
    $("#arRetry", body).onclick = () => openDay(entry); $("#arBack", body).onclick = renderList; return;
  }
  S.entry = entry; S.tab = "screens"; renderDay();
}

function renderDay() {
  const d = S.open, body = $("#arBody", S.el);
  const evs = d.events.flatMap(expand).sort((a, b) => (a.time || 0) - (b.time || 0));
  const chats = d.notifications.filter((n) => (n.ms || CHAT_PKGS.has(n.package)) && !isNotifNoise(n));
  const other = d.notifications.filter((n) => !(n.ms || CHAT_PKGS.has(n.package)));
  const tabs = [["screens", "🖼 Screenshots", d.screens.length], ["chats", "💬 Chats", chats.length], ["events", "🔗 Links & text", evs.length], ["other", "🔔 Other", other.length], ["loc", "📍 Locations", d.locations.length]];
  let html = '<div class="page-h" style="margin:0 0 8px"><button class="small ghost" id="arBack">' + icon("left", 18) + ' All days</button><h3 style="margin:0 8px">' +
    esc(fmtDay(new Date(S.entry.day + "T12:00:00").getTime())) + '</h3><span class="sp"></span><a class="chip" target="_blank" rel="noopener" href="https://drive.google.com/file/d/' + esc(S.entry.fileId) + '/view">' + icon("external", 14) + " Drive</a>" +
    '<button class="small ghost" id="arZip">' + icon("download", 15) + " Zip</button></div>" +
    '<div class="chips" style="margin-bottom:10px">' + tabs.map(([k, l, n]) => '<span class="chip' + (S.tab === k ? " on" : "") + '" data-tab="' + k + '">' + l + ' <span class="n">' + n + "</span></span>").join("") + "</div>";
  if (S.tab === "screens") {
    const byHour = new Map();
    d.screens.flatMap(expandShot).forEach((s) => { const hh = new Date(s.time || 0); hh.setMinutes(0, 0, 0); const k = hh.getTime(); if (!byHour.has(k)) byHour.set(k, []); byHour.get(k).push(s); });
    html += byHour.size ? [...byHour.entries()].map(([hs, list]) => '<div class="card"><h3>' + esc(new Date(hs).toLocaleTimeString([], { hour: "numeric" })) + ' <span class="muted small">· ' + list.length + '</span></h3><div class="shots">' +
      list.map((s) => '<div class="shot" data-shot="' + esc(s.id) + '"><img class="ok" loading="lazy" src="' + esc(s._blob || "") + '" alt=""><div class="cap"><span>' + esc(fmtTime(s.time || 0)) + " · " + esc(APP_NAMES[s.pkg] || (s.pkg || "").split(".").pop() || "") + "</span></div></div>").join("") + "</div></div>").join("")
      : empty("🖼", "No screenshots archived for this day.");
  } else if (S.tab === "chats") {
    html += convs(chats, (n) => notifConv(n).conv, (n) => n.package, (g) => g.msgs.map((n) => chatBubble(n, g)).join(""));
  } else if (S.tab === "events") {
    html += convs(evs.filter((e) => e.type !== "tap"), (e) => e.conv || APP_NAMES[e.pkg] || e.pkg || "Other", (e) => e.pkg, (g) => g.msgs.map(evBubble).join(""));
  } else if (S.tab === "other") {
    html += other.length ? '<div class="card">' + other.sort((a, b) => (a.time || 0) - (b.time || 0)).map((n) => '<div class="row">' + (n._iconUrl ? '<img class="ppic-s" src="' + esc(n._iconUrl) + '">' : '<span class="call-ic">' + appEmoji(n.package) + "</span>") +
      '<div class="grow"><div class="t1">' + esc(n.title || n.app || "") + '</div><div class="t2">' + esc(n.text || "") + '</div></div><div class="r">' + esc(fmtTime(n.time || 0)) + "</div></div>").join("") + "</div>" : empty("🔔", "No other notifications.");
  } else {
    html += d.locations.length ? '<div class="card">' + d.locations.sort((a, b) => (a.time || 0) - (b.time || 0)).map((l) => '<div class="row"><span class="call-ic">📍</span><div class="grow"><div class="t1">' + (+l.lat).toFixed(5) + ", " + (+l.lng).toFixed(5) +
      '</div><div class="t2">' + esc(fmtTimeSec(l.time || 0)) + (l.accuracy ? " · ±" + Math.round(l.accuracy) + " m" : "") + '</div></div><a class="chip" target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + l.lat + "," + l.lng + '">Map</a></div>').join("") + "</div>" : empty("📍", "No locations.");
  }
  body.innerHTML = html;
  body.onclick = (e) => {
    if (e.target.closest("#arBack")) { S.open = null; renderList(); return; }
    if (e.target.closest("#arZip")) { const a = document.createElement("a"); a.href = URL.createObjectURL(d.blob); a.download = S.entry.name || S.entry.day + ".zip"; a.click(); return; }
    const t = e.target.closest("[data-tab]"); if (t) { S.tab = t.dataset.tab; renderDay(); return; }
    const sh = e.target.closest("[data-shot]"); if (sh) { const s = d.screens.find((x) => x.id === sh.dataset.shot); if (s) imageLightbox(s._blob, fmtDateTime(s.time || 0)); return; }
    const im = e.target.closest("img[data-full]"); if (im) { imageLightbox(im.src, "Photo"); return; }
    const cv = e.target.closest("[data-conv]"); if (cv) { const box = cv.nextElementSibling; box.classList.toggle("hidden"); }
  };
}

/** Collapsible conversation cards (newest conversation first). */
function convs(items, nameOf, pkgOf, bodyOf) {
  const m = new Map();
  items.forEach((x) => { const n = nameOf(x); if (!m.has(n)) m.set(n, { name: n, pkg: pkgOf(x), msgs: [], last: 0, group: !!x.group }); const g = m.get(n); g.msgs.push(x); g.last = Math.max(g.last, x.time || 0); });
  const list = [...m.values()].sort((a, b) => b.last - a.last);
  if (!list.length) return empty("💬", "Nothing archived here for this day.");
  return list.map((g, i) => { g.msgs.sort((a, b) => (a.time || 0) - (b.time || 0));
    const del = g.msgs.filter((x) => isDeletedText(x.text)).length;
    return '<div class="card"><div class="ev-gh tap" data-conv>' + avatar(g.name, 34) + '<div class="grow"><div class="nm">' + appEmoji(g.pkg) + " " + esc(g.name) + (del ? " " + delBadge(del + " deleted") : "") +
      '</div><div class="muted small">' + g.msgs.length + " · last " + esc(fmtTime(g.last)) + '</div></div></div><div class="ev-thread' + (i > 2 ? " hidden" : "") + '">' + bodyOf(g) + "</div></div>"; }).join("");
}

function chatBubble(n, g) {
  if (!g._del) g._del = matchDeleted(g.msgs);
  const { orig, deletedIds } = g._del;
  const ph = isDeletedText(n.text);
  if (ph && orig.get(n.id)) return "";
  const out = isOutgoing(n), del = deletedIds.has(n.id);
  return '<div class="msg' + (out ? " out" : "") + (del || ph ? " deleted" : "") + '">' + (g.group && !out && n.sender ? '<div class="who">' + esc(n.sender) + "</div>" : "") +
    (del ? '<div class="del-tag">🚫 This message was deleted — recovered:</div>' : ph ? '<div class="del-tag">🚫 ' + esc(n.text) + "</div>" : "") + (ph ? "" : esc(n.text || "")) +
    (n._imgUrl ? '<img data-full src="' + esc(n._imgUrl) + '" alt="photo">' : "") + '<div class="at">' + esc(fmtTime(n.time || 0)) + "</div></div>";
}
function evBubble(e) {
  const out = e.dir === "out";
  const body = e.type === "link" && e.url ? '🔗 <a class="ev-url" target="_blank" rel="noopener noreferrer nofollow" href="' + esc(/^https?:/i.test(e.url) ? e.url : "https://" + e.url) + '">' + esc(e.url) + "</a>" : esc(e.text || "");
  return '<div class="msg' + (out ? " out" : "") + (isDeletedText(e.text) ? " deleted" : "") + '">' + body + '<div class="at">' + esc(fmtTimeSec(e.time || 0)) + "</div></div>";
}

export function unmount() { document.querySelectorAll(".lb").forEach((x) => x.remove()); S = null; }

// App drill-in: tap any app in "App usage" to see everything captured for it on that day —
import { shotsRange } from "./shotstore.js";
// how long and when it was used, the screenshots taken while it was on screen, the websites
// visited (for browsers), and the conversations (for chat apps). All correlated client-side from
// the collections the phone already writes (activity / screens / events / notifications), so it
// needs no app update. Queries are by TIME RANGE for the day + a client-side package filter, which
// avoids composite indexes and keeps reads bounded to a single day (cached, so re-opening is free).
import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit } from "./fb.js";
import { eventsRange } from "./evstore.js";
import {
  $, esc, h, sheet, loading, empty, errorBox, startOfDay, fmtTime, fmtTimeSec, fmtMin,
  appEmoji, APP_NAMES, isBrowser, isChatApp, notifConv, isNotifNoise, isOutgoing,
  avatarImg, thumbSrc, fullSrc, imageLightbox,
} from "./util.js";
import { icon } from "./icons.js";
import { openDetail } from "./detail.js";

const DAY = 86400000;
const CAP = { screens: 600, events: 1200, notifications: 1200 };

// Fetch one collection for the whole day (time range, newest first, capped). Cached on ctx so
// opening several apps for the same day costs one read each — and past days never change, so they
// stay cached for the session. Composite-index-free: package filtering happens in the browser.
async function dayDocs(ctx, coll, day) {
  const today = day === startOfDay();
  const key = "appday:" + coll + ":" + day;
  if (!today) { const c = ctx.cache.get(key); if (c) return c; }
  if (coll === "screens") {
    const rows = (await shotsRange(ctx.dev, day, day + DAY, CAP[coll], true)).slice(0, CAP[coll]);
    const out = { rows, capped: rows.length >= CAP[coll] };
    if (!today) ctx.cache.set(key, out);
    return out;
  }
  if (coll === "events") {
    const rows = (await eventsRange(ctx.dev, day, day + DAY, CAP[coll])).slice(0, CAP[coll]);
    const out = { rows, capped: rows.length >= CAP[coll] };
    if (!today) ctx.cache.set(key, out);
    return out;
  }
  const snap = await getDocs(query(sub(ctx.dev, coll),
    where("time", ">=", day), where("time", "<", day + DAY), orderBy("time", "desc"), limit(CAP[coll])));
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const out = { rows, capped: snap.size >= CAP[coll] };
  if (!today) ctx.cache.set(key, out);
  return out;
}

const appName = (pkg, fallback) => APP_NAMES[pkg] || fallback || pkg || "App";

/** Open the full-day drill-in for one app. item = { pkg, app?, day, sessions?, minutes? } */
export async function openApp(ctx, item) {
  const pkg = item.pkg, name = appName(pkg, item.app), day = item.day || startOfDay();
  const { el, close } = sheet(appEmoji(pkg) + " " + name, loading("Gathering this app's activity…"));
  try {
    const [screens, events, notifs] = await Promise.all([
      dayDocs(ctx, "screens", day), dayDocs(ctx, "events", day), dayDocs(ctx, "notifications", day),
    ]);
    const shots = screens.rows.filter((s) => s.pkg === pkg);                 // newest first
    const evs = events.rows.filter((e) => e.pkg === pkg);
    const nfs = notifs.rows.filter((n) => n.package === pkg && !isNotifNoise(n));
    el.innerHTML = view({ pkg, name, day, item, shots, evs, nfs, capped: screens.capped });
    wire(el, ctx, { pkg, name, day, shots, evs, nfs });
  } catch (e) { el.innerHTML = errorBox(e); }
  return close;
}

// ---- render -----------------------------------------------------------------------------------
function usageCard(item, evs, nfs, shots) {
  const sessions = (item.sessions || []).slice().sort((a, b) => (a.start || 0) - (b.start || 0));
  const mins = item.minutes != null ? item.minutes : sessions.reduce((a, s) => a + (s.minutes || Math.round(((s.end || 0) - (s.start || 0)) / 60000)), 0);
  const times = [...evs, ...nfs, ...shots].map((x) => x.time || 0).filter(Boolean);
  const first = times.length ? Math.min(...times) : 0, last = times.length ? Math.max(...times) : 0;
  const kv = [];
  if (mins) kv.push(["Screen time", esc(fmtMin(mins))]);
  if (sessions.length) kv.push(["Sessions", sessions.length + ""]);
  if (first) kv.push(["Active", esc(fmtTime(first)) + " – " + esc(fmtTime(last))]);
  kv.push(["Captured", shots.length + " shot" + (shots.length === 1 ? "" : "s") + " · " + evs.length + " on-screen · " + nfs.length + " notif"]);
  let html = '<div class="card ad-usage"><dl class="kv">' +
    kv.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") + "</dl>";
  if (sessions.length) {
    html += '<div class="ad-sessions">' + sessions.slice().reverse().map((s) =>
      '<div class="ad-sess"><span>' + esc(fmtTime(s.start)) + " – " + esc(fmtTime(s.end)) + "</span>" +
      '<span class="muted small">' + esc(fmtMin(s.minutes || Math.round(((s.end || 0) - (s.start || 0)) / 60000))) + "</span></div>").join("") + "</div>";
  }
  return html + "</div>";
}

// A browser's visited links, newest first, de-duped when the same URL repeats back-to-back.
function websitesCard(evs) {
  let links = evs.filter((e) => e.type === "link" && e.url).sort((a, b) => (b.time || 0) - (a.time || 0));
  const out = []; let prev = "";
  for (const e of links) { const u = String(e.url).trim(); if (u && u !== prev) { out.push(e); prev = u; } }
  if (!out.length) return "";
  return '<div class="card"><h3>' + icon("link", 17) + " Websites visited <span class=\"muted small\">" + out.length + "</span></h3>" +
    '<div class="ad-links">' + out.map((e) => {
      const u = esc(e.url), safe = /^https?:\/\//i.test(e.url) ? u : "https://" + u;
      let host = e.url; try { host = new URL(safe).hostname.replace(/^www\./, ""); } catch (x) {}
      return '<div class="ad-link tap" data-id="' + esc(e.id) + '"><span class="ad-fav">🔗</span>' +
        '<div class="grow"><a class="ev-url" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">' + u + "</a>" +
        '<div class="muted small">' + esc(host) + " · " + esc(fmtTime(e.time || 0)) + "</div></div>" +
        '<span class="ev-info">ℹ️</span></div>';
    }).join("") + "</div></div>";
}

// Chat conversations for a messaging app: notifications (real sender) + on-screen message captures,
// grouped by conversation, shown as threads. Tap a bubble for the full correlated detail.
function conversationsCards(pkg, nfs, evs) {
  const gm = new Map();
  const add = (convKey, convName, msg) => {
    if (!gm.has(convKey)) gm.set(convKey, { key: convKey, name: convName, items: [], last: 0 });
    const g = gm.get(convKey); g.items.push(msg); if ((msg.time || 0) > g.last) g.last = msg.time || 0;
  };
  for (const nf of nfs) { const c = notifConv(nf); add(c.key, c.conv, { time: nf.time, text: nf.text || nf.title || "", out: isOutgoing(nf), sender: nf.sender, img: nf.img, nf }); }
  for (const e of evs) {
    if (e.type !== "message" || !String(e.text || "").trim()) continue;
    const conv = e.conv || "On screen", k = pkg + "|" + conv.toLowerCase();
    add(k, conv, { time: e.time, text: e.text, out: e.dir === "out", seen: true, ev: e });
  }
  const groups = [...gm.values()].filter((g) => g.items.length).sort((a, b) => b.last - a.last);
  if (!groups.length) return "";
  return groups.map((g) => {
    const seen = new Set();
    g.items = g.items.sort((a, b) => (a.time || 0) - (b.time || 0))
      .filter((m) => { const k = (m.text || "") + "|" + (m.out ? 1 : 0); if (seen.has(k)) return false; seen.add(k); return true; });
    return '<div class="card ad-conv"><div class="ad-conv-h">' + avatarImg("", g.name, 34) +
      '<div class="grow"><div class="nm">' + esc(g.name) + '</div><div class="muted small">' +
      g.items.length + " message" + (g.items.length === 1 ? "" : "s") + "</div></div></div>" +
      '<div class="ad-thread">' + g.items.map((m) =>
        '<div class="msg tap' + (m.out ? " out" : "") + (m.seen ? " onscreen" : "") + '" data-mid="' + esc((m.nf || m.ev || {}).id || "") + '">' +
        (m.out ? '<div class="who">You</div>' : m.sender && m.sender !== "You" ? '<div class="who">' + esc(m.sender) + "</div>" : "") +
        (m.img ? '<img data-img="' + esc(m.img) + '" alt="photo">' : "") + esc(m.text || "") +
        '<div class="at">' + (m.seen ? "seen " : "") + esc(fmtTime(m.time || 0)) + "</div></div>").join("") + "</div></div>";
  }).join("");
}

// Non-chat, non-browser apps: whatever on-screen text/taps were captured, as a simple feed.
function activityCard(evs) {
  const rows = evs.filter((e) => e.type !== "link" && String(e.text || "").trim()).sort((a, b) => (b.time || 0) - (a.time || 0));
  if (!rows.length) return "";
  return '<div class="card"><h3>👁 On-screen text <span class="muted small">' + rows.length + "</span></h3>" +
    '<div class="ad-feed">' + rows.map((e) =>
      '<div class="ad-feedrow tap" data-id="' + esc(e.id) + '"><span>' + (e.type === "tap" ? "👆" : "💬") + "</span>" +
      '<div class="grow"><div>' + esc(e.text) + '</div><div class="muted small">' + esc(fmtTimeSec(e.time || 0)) + "</div></div></div>").join("") + "</div></div>";
}

function shotsCard(shots, capped) {
  if (!shots.length) return '<div class="card"><h3>' + icon("image", 17) + " Screenshots</h3>" +
    '<p class="muted small">No screenshots were captured while this app was on screen' + (capped ? " in the most recent batch" : " on this day") + ".</p></div>";
  return '<div class="card"><h3>' + icon("image", 17) + " Screenshots <span class=\"muted small\">" + shots.length + (capped ? "+" : "") + "</span></h3>" +
    '<div class="ad-shots">' + shots.map((s) =>
      '<div class="ad-shot" data-sid="' + esc(s.id) + '"><img loading="lazy" decoding="async" alt="">' +
      '<span class="ad-shot-t">' + esc(fmtTime(s.time || 0)) + "</span></div>").join("") + "</div></div>";
}

function view({ pkg, name, day, item, shots, evs, nfs, capped }) {
  const dayLabel = new Date(day).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  let html = '<div class="ad-day muted small">' + esc(dayLabel) + "</div>";
  html += usageCard(item, evs, nfs, shots);
  if (isBrowser(pkg)) html += websitesCard(evs);
  if (isChatApp(pkg)) { const c = conversationsCards(pkg, nfs, evs); html += c || '<div class="card"><p class="muted small">No conversations were captured for ' + esc(name) + " on this day. The screenshots below may still show chats.</p></div>"; }
  if (!isBrowser(pkg) && !isChatApp(pkg)) html += activityCard(evs);
  html += shotsCard(shots, capped);
  html += '<p class="muted small ad-foot">Activity is correlated by time and app from what the phone captured — screenshots, on-screen text and notifications. Chat senders come from notifications; text read off the screen is marked “seen”.</p>';
  return html;
}

// ---- interactions -----------------------------------------------------------------------------
function wire(el, ctx, { pkg, name, day, shots, evs, nfs }) {
  // Screenshots → full-screen (fetch screenFull if the grid only has a thumb).
  const shotById = new Map(shots.map((s) => [s.id, s]));
  el.querySelectorAll(".ad-shot").forEach((cell) => {
    const s = shotById.get(cell.dataset.sid), img = cell.firstElementChild;
    const t = thumbSrc(s); if (t) img.src = t; else img.src = fullSrc(s);
    img.onerror = () => cell.classList.add("gone");
    cell.onclick = async () => {
      let full = fullSrc(s);
      if (!full) { try { const d = await getDoc(doc(db, "devices", ctx.dev, "screenFull", s.id)); if (d.exists() && d.data().image) full = "data:image/" + (d.data().fmt || "webp") + ";base64," + d.data().image; } catch (e) {} }
      imageLightbox(full || t, name + " · " + fmtTimeSec(s.time || 0));
    };
  });
  // Chat photos inline.
  el.querySelectorAll("img[data-img]").forEach((img) => loadNotifPhoto(ctx.dev, img, name));
  // Links / messages / text rows → full correlated detail.
  el.addEventListener("click", (e) => {
    if (e.target.closest("a.ev-url")) return;                 // let links open
    if (e.target.tagName === "IMG" && e.target.dataset.img && e.target.src) { imageLightbox(e.target.src, name + " · photo"); return; }
    const link = e.target.closest(".ad-link[data-id]");
    if (link) { const d = evs.find((x) => x.id === link.dataset.id); if (d) openDetail(ctx, { kind: "link", time: d.time, pkg, app: name, url: d.url, text: d.text, category: d.category, conv: d.conv, dir: d.dir, id: d.id }); return; }
    const feed = e.target.closest(".ad-feedrow[data-id]");
    if (feed) { const d = evs.find((x) => x.id === feed.dataset.id); if (d) openDetail(ctx, { kind: "text", time: d.time, pkg, app: name, text: d.text, category: d.category, conv: d.conv, dir: d.dir, id: d.id }); return; }
    const bub = e.target.closest(".msg[data-mid]");
    if (bub && bub.dataset.mid) {
      const nf = nfs.find((x) => x.id === bub.dataset.mid), ev = evs.find((x) => x.id === bub.dataset.mid);
      if (nf) openDetail(ctx, { kind: "chat", time: nf.time, pkg, app: name, text: nf.text, sender: nf.sender, dir: nf.dir, conv: notifConv(nf).conv, group: !!nf.group, img: nf.img, id: nf.id });
      else if (ev) openDetail(ctx, { kind: "text", time: ev.time, pkg, app: name, text: ev.text, conv: ev.conv, dir: ev.dir, id: ev.id });
    }
  });
}

const _photoCache = new Map();
async function loadNotifPhoto(dev, img, name) {
  const id = img.dataset.img;
  if (!_photoCache.has(id)) {
    _photoCache.set(id, getDoc(doc(db, "devices", dev, "notifImages", id))
      .then((d) => (d.exists() && d.data().image ? "data:image/" + (d.data().fmt || "jpeg") + ";base64," + d.data().image : ""))
      .catch(() => ""));
  }
  const src = await _photoCache.get(id);
  if (src) img.src = src; else img.remove();
}

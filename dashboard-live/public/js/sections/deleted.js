// "Deleted on phone" — everything the app noticed being deleted on the child's device, in one
import { importantShots } from "../shotstore.js";
// place, each opening the full-info popup (which shows the preserved screenshots + the chat text
// captured around that moment — i.e. the recovered content). Three signals the app already writes:
//   • calls   — callLogs/appCalls with deleted:true (MonitorService diffs the phone's call log)
//   • bursts  — screens flagged important + deleteGroup (the evidence burst around a delete tap)
//   • taps    — events of type "tap" whose label is a delete/unsend action
import { sub, getDocs, query, where, orderBy, limit } from "../fb.js";
import { eventsRange, eventsPage } from "../evstore.js";
import { $, esc, h, appEmoji, APP_NAMES, fmtDateTime, fmtDay, dayKey, loading, empty, errorBox,
  toast, dateFilter, rangeKey, DELETED_TEXTS, isDeletedText, delBadge } from "../util.js";
import { icon } from "../icons.js";
import { openDetail } from "../detail.js";

const DELETE_RE = /\b(delete|deleted|unsend|unsent|remove|removed|clear chat)\b/i;
const KINDS = [["all", "All"], ["msg", "💬 Deleted messages"], ["call", "📞 Calls"], ["burst", "🖼️ Delete moments"], ["tap", "💬 Delete actions"]];
let S = null;

// Friendly names for the non-chat packages a delete can happen in, so rows aren't cryptic pkg ids.
const FRIENDLY = {
  "com.android.systemui": "Notifications", "com.android.launcher3": "Home screen", "com.motorola.launcher3": "Home screen",
  "com.sec.android.app.launcher": "Home screen", "com.google.android.apps.nexuslauncher": "Home screen",
  "com.google.android.dialer": "Phone", "com.android.dialer": "Phone", "com.android.incallui": "Phone",
  "com.google.android.contacts": "Contacts", "com.android.contacts": "Contacts",
  "com.android.gallery3d": "Gallery", "com.google.android.apps.photos": "Photos", "com.android.documentsui": "Files",
};
const appName = (pkg) => APP_NAMES[pkg] || FRIENDLY[pkg] || pkg || null;
const key = () => "deleted:" + rangeKey(S.range);
const inRange = (t) => !S.range || (t >= S.range.from && t < S.range.to);

export async function mount(view, ctx) {
  S = { ctx, kind: "all", date: { k: "all" }, range: null, el: null };
  S.el = h('<div><div class="page-h"><h2>Deleted on phone</h2><span class="sp"></span>' +
    KINDS.map(([k, l]) => '<span class="chip' + (k === "all" ? " on" : "") + '" data-k="' + k + '">' + l + "</span>").join("") +
    '<button class="small ghost" id="dlRefresh" title="Reload">' + icon("refresh", 16) + "</button></div>" +
    '<p class="muted small" style="margin:-6px 0 12px">Content the phone caught being deleted — deleted calls, and the screenshots &amp; chat text preserved when a delete or unsend was detected. Tap any item for the full picture.</p>' +
    '<div class="filters"><div class="chips" id="dlDates"></div></div>' +
    '<div id="dlBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-k]"); if (!c) return;
    S.kind = c.dataset.k; S.el.querySelectorAll("[data-k]").forEach((x) => x.classList.toggle("on", x === c)); render();
  };
  $("#dlRefresh", S.el).onclick = () => { [...ctx.cache.keys()].filter((k) => k.startsWith("deleted")).forEach((k) => ctx.cache.delete(k)); load(); };
  dateFilter($("#dlDates", S.el), S.date, (r) => { S.range = r; load(); });
  load();
}

async function load() {
  const body = $("#dlBody", S.el), mine = S;
  if (!S.ctx.cache.get(key())) {
    body.innerHTML = loading();
    let entries;
    try { entries = await build(); } catch (e) { if (S === mine) body.innerHTML = errorBox(e); return; }
    S.ctx.cache.set(key(), entries);
  }
  if (S === mine) render();
}

async function build() {
  const dev = S.ctx.dev;
  const grab = (coll, q) => getDocs(q).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))).catch(() => []);
  const evP = S.range ? eventsRange(dev, S.range.from, S.range.to, 1000) : eventsPage(dev, {}, 600);
  const [calls, appcalls, shots, events, phs] = await Promise.all([
    grab("callLogs", query(sub(dev, "callLogs"), where("deleted", "==", true), limit(300))),
    grab("appCalls", query(sub(dev, "appCalls"), where("deleted", "==", true), limit(300))),
    importantShots(dev, 400).catch(() => []),
    evP.catch(() => []),
    // "This message was deleted" re-posts (WhatsApp, Instagram unsend, …).
    grab("notifications", query(sub(dev, "notifications"), where("text", "in", DELETED_TEXTS), limit(300))),
  ]);
  const out = [];
  // Recover each deleted message: the original notification has the SAME message time.
  const recovered = await Promise.all(phs.filter((p) => inRange(p.time || 0)).map(async (p) => {
    const same = await grab("notifications", query(sub(dev, "notifications"), where("time", "==", p.time || 0), limit(20)));
    const o = same.find((m) => !isDeletedText(m.text) && (m.conv || m.title || "") === (p.conv || p.title || ""));
    return { p, o };
  }));
  for (const { p, o } of recovered) {
    out.push({ cat: "msg", time: p.time || 0, pkg: p.package, app: p.app || appName(p.package), conv: p.conv || p.title,
      title: o ? (o.text || (o.img ? "📷 Photo" : "")) : null, sender: p.sender, dir: p.dir, img: o && o.img, id: p.id });
  }
  // Deleted messages seen ON SCREEN (no notification) - show them too, with the likely original.
  for (const e of events) {
    if (e.type !== "message" || !isDeletedText(e.text) || !inRange(e.time || 0)) continue;
    const prev = events.filter((x) => x.type === "message" && x.conv === e.conv && (x.dir || "") === (e.dir || "") && (x.time || 0) < (e.time || 0) && !isDeletedText(x.text))
      .sort((a, b) => (b.time || 0) - (a.time || 0))[0];
    out.push({ cat: "msg", time: e.time || 0, pkg: e.pkg, app: appName(e.pkg), conv: e.conv, title: prev ? prev.text : null, likely: !!prev, dir: e.dir, id: e.id });
  }
  for (const c of [...calls, ...appcalls]) {
    const t = c.time || c.deletedAt || 0; if (!inRange(t)) continue;
    out.push({ cat: "call", time: t, pkg: c.package, app: c.app || appName(c.package) || "Phone call",
      title: c.name || c.contact || c.number || "Unknown", sub: c.type || c.direction || "call",
      conv: c.name || c.contact || null, id: c.id });
  }
  const groups = new Map();
  for (const s of shots) {
    if (!s.deleteGroup || !inRange(s.time || 0)) continue;
    const g = groups.get(s.deleteGroup) || { time: s.time || 0, count: 0, pkg: null };
    g.count++; if ((s.time || 0) && (!g.time || s.time < g.time)) g.time = s.time; if (s.pkg && !g.pkg) g.pkg = s.pkg;
    groups.set(s.deleteGroup, g);
  }
  // Recover WHO the deletion was with: the chat name captured on an event in the same app within a
  // couple of minutes of the delete moment (we already capture conv on messages/links/taps).
  const convNear = (pkg, t) => {
    let best = null, bestDt = 2 * 60000;
    for (const e of events) {
      if (!e.conv || (pkg && e.pkg && e.pkg !== pkg)) continue;
      const dt = Math.abs((e.time || 0) - t); if (dt <= bestDt) { bestDt = dt; best = e.conv; }
    }
    return best;
  };
  for (const [dg, g] of groups) out.push({ cat: "burst", time: g.time, pkg: g.pkg, app: appName(g.pkg), conv: convNear(g.pkg, g.time), count: g.count, id: "g" + dg });
  for (const e of events) {
    if (e.type !== "tap" || !DELETE_RE.test(String(e.text || ""))) continue;
    if (!inRange(e.time || 0)) continue;
    out.push({ cat: "tap", time: e.time || 0, pkg: e.pkg, app: appName(e.pkg), conv: e.conv, text: e.text, id: e.id });
  }
  return out.sort((a, b) => (b.time || 0) - (a.time || 0));
}

function rowHtml(e) {
  if (e.cat === "msg") {
    const who = e.dir === "out" ? "Deleted by the child" : "Deleted by " + (e.sender && e.sender !== "You" ? e.sender : e.conv || "the sender");
    return '<div class="row tap deleted" data-id="' + esc(e.id) + '"><span class="call-ic">💬</span><div class="grow"><div class="t1">' + delBadge("This message was deleted") + " " +
      esc(e.conv || "") + '</div><div class="del-text">' + (e.title ? (e.likely ? '<span class="muted small">likely: </span>' : "") + esc(e.title) : '<span class="muted">original not captured</span>') + "</div>" +
      '<div class="t2">' + esc([e.app, who].filter(Boolean).join(" · ")) + " · " + esc(fmtDateTime(e.time || 0)) + "</div></div></div>";
  }
  const ic = e.cat === "call" ? "📞" : e.cat === "burst" ? "🖼️" : "🗑️";
  const t1 = e.cat === "call" ? esc(e.title) : e.cat === "burst" ? "Deleted content preserved" : esc(e.text || "Delete");
  const bits = [e.app, e.conv ? "👤 " + e.conv : null, e.cat === "burst" ? e.count + " screenshot" + (e.count === 1 ? "" : "s") : null,
    e.cat === "call" ? e.sub : null].filter(Boolean).map(esc);
  return '<div class="row tap" data-id="' + esc(e.id) + '"><span class="call-ic">' + ic + '</span>' +
    '<div class="grow"><div class="t1">' + t1 + ' <span class="badge bad">deleted on phone</span></div>' +
    '<div class="t2">' + (bits.length ? bits.join(" · ") + " · " : "") + esc(fmtDateTime(e.time || 0)) + "</div></div></div>";
}

function render() {
  const all = S.ctx.cache.get(key()) || [], body = $("#dlBody", S.el);
  const counts = { msg: 0, call: 0, burst: 0, tap: 0 }; all.forEach((e) => counts[e.cat]++);
  S.el.querySelectorAll("[data-k]").forEach((c) => {
    const k = c.dataset.k, base = KINDS.find((x) => x[0] === k)[1];
    c.innerHTML = k === "all" ? base : base + ' <span class="n">' + (counts[k] || 0) + "</span>";
  });
  const list = S.kind === "all" ? all : all.filter((e) => e.cat === S.kind);
  S.list = list;
  if (!list.length) {
    body.innerHTML = empty("🗑️", S.range ? "Nothing deleted was captured on this day."
      : "No deletions caught yet. The app flags deleted calls and preserves screenshots + chat text when it detects a delete or unsend.");
    return;
  }
  let html = '<div class="card">', lastDay = "";
  for (const e of list) {
    const dk = dayKey(e.time || 0);
    if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(e.time || 0)) + "</div>"; lastDay = dk; }
    html += rowHtml(e);
  }
  body.innerHTML = html + "</div>";
  $(".card", body).onclick = (ev) => {
    const r = ev.target.closest(".row[data-id]"); if (!r) return;
    const e = list.find((x) => x.id === r.dataset.id); if (!e) return;
    openDetail(S.ctx, {
      kind: "text", time: e.time, pkg: e.pkg, app: e.app, conv: e.conv,
      text: e.cat === "msg" ? "🚫 Deleted message" + (e.title ? " — recovered: " + e.title : " (original not captured)")
        : e.cat === "call" ? (e.sub + " call — " + e.title)
        : e.cat === "burst" ? "Deletion detected — screenshots preserved from this moment"
        : e.text,
    });
  };
}

export function unmount() { document.querySelectorAll(".modal, .lb").forEach((x) => x.remove()); S = null; }

// "Deleted on phone" — everything the app noticed being deleted on the child's device, in one
// place, each opening the full-info popup (which shows the preserved screenshots + the chat text
// captured around that moment — i.e. the recovered content). Three signals the app already writes:
//   • calls   — callLogs/appCalls with deleted:true (MonitorService diffs the phone's call log)
//   • bursts  — screens flagged important + deleteGroup (the evidence burst around a delete tap)
//   • taps    — events of type "tap" whose label is a delete/unsend action
import { sub, getDocs, query, where, orderBy, limit } from "../fb.js";
import { $, esc, h, appEmoji, APP_NAMES, fmtDateTime, fmtDay, dayKey, loading, empty, errorBox,
  toast, dateFilter, rangeKey } from "../util.js";
import { icon } from "../icons.js";
import { openDetail } from "../detail.js";

const DELETE_RE = /\b(delete|deleted|unsend|unsent|remove|removed|clear chat)\b/i;
const KINDS = [["all", "All"], ["call", "📞 Calls"], ["burst", "🖼️ Delete moments"], ["tap", "💬 Delete actions"]];
let S = null;

const appName = (pkg) => APP_NAMES[pkg] || pkg || null;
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
  const evQ = S.range
    ? query(sub(dev, "events"), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(1000))
    : query(sub(dev, "events"), orderBy("time", "desc"), limit(600));
  const [calls, appcalls, shots, events] = await Promise.all([
    grab("callLogs", query(sub(dev, "callLogs"), where("deleted", "==", true), limit(300))),
    grab("appCalls", query(sub(dev, "appCalls"), where("deleted", "==", true), limit(300))),
    grab("screens", query(sub(dev, "screens"), where("important", "==", true), limit(400))),
    grab("events", evQ),
  ]);
  const out = [];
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
  for (const [dg, g] of groups) out.push({ cat: "burst", time: g.time, pkg: g.pkg, app: appName(g.pkg), count: g.count, id: "g" + dg });
  for (const e of events) {
    if (e.type !== "tap" || !DELETE_RE.test(String(e.text || ""))) continue;
    if (!inRange(e.time || 0)) continue;
    out.push({ cat: "tap", time: e.time || 0, pkg: e.pkg, app: appName(e.pkg), conv: e.conv, text: e.text, id: e.id });
  }
  return out.sort((a, b) => (b.time || 0) - (a.time || 0));
}

function rowHtml(e) {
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
  const counts = { call: 0, burst: 0, tap: 0 }; all.forEach((e) => counts[e.cat]++);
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
      text: e.cat === "call" ? (e.sub + " call — " + e.title)
        : e.cat === "burst" ? "Deletion detected — screenshots preserved from this moment"
        : e.text,
    });
  };
}

export function unmount() { document.querySelectorAll(".modal, .lb").forEach((x) => x.remove()); S = null; }

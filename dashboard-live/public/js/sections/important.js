import { db, sub, doc, getDoc, getDocs, query, where, limit } from "../fb.js";
import { importantShots } from "../shotstore.js";
import { $, $$, esc, h, fmtDateTime, fmtDay, fmtDur, appEmoji, thumbSrc, fullSrc, avatar, loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, busy } from "../util.js";
import { setShotImportant, setCallImportant, setChatImportant, setHourImportant, setDayImportant, deleteShots } from "../actions.js";
import { openHistory } from "./calls.js";
import { icon } from "../icons.js";

let S = null;

export async function mount(view, ctx) {
  S = { ctx, el: null, sel: { on: false, set: new Set() } };
  S.el = h('<div><div class="page-h"><h2>Important</h2><span class="muted small">Everything you marked, in one place. ⭐ items are never deleted by folder or bulk deletes.</span></div><div id="imBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  const dev = ctx.dev, q = (coll) => getDocs(query(sub(dev, coll), where("important", "==", true), limit(300))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))).catch(() => []);
  try {
    const [shots, calls, apps, chats, hours, flags] = await Promise.all([importantShots(dev, 300).catch(() => []), q("callLogs"), q("appCalls"), q("chatFlags"), q("hours"), q("flags")]);
    if (!S) return;
    S.d = { shots: shots.sort((a, b) => (b.time || 0) - (a.time || 0)), calls, apps, chats, hours, days: flags.filter((f) => f.id.startsWith("day_")) };
    render();
  } catch (e) { $("#imBody", S.el).innerHTML = errorBox(e); }
}

function render() {
  const d = S.d, box = $("#imBody", S.el);
  const total = d.shots.length + d.calls.length + d.apps.length + d.chats.length + d.hours.length + d.days.length;
  if (!total) { box.innerHTML = empty("⭐", "Nothing marked important yet. Use ☆ / ⭐ on screenshots, folders, chats and calls."); removeSelectBar(S.el); return; }
  const unbtn = (kind, id) => '<button class="small ghost" data-un="' + kind + '" data-id="' + esc(id) + '">' + icon("star", 14) + ' Unmark</button>';
  let html = "";
  if (d.shots.length) {
    html += '<div class="card"><h3>Screenshots · ' + d.shots.length + '<span class="sp" style="flex:1"></span>' +
      '<button class="ghost small" id="imSelShots">' + (S.sel.on ? "Done" : icon("select", 15) + " Select") + "</button></h3>" +
      '<div class="shots">' + d.shots.map((s) => {
        const on = S.sel.set.has(s.id);
        return '<div class="shot' + (on ? " sel" : "") + '" data-shot="' + esc(s.id) + '"><img class="ok" loading="lazy" src="' + esc(thumbSrc(s)) + '" alt=""><div class="cap"><span>' + esc(fmtDateTime(s.time || 0)) +
          "</span></div>" + (S.sel.on ? '<span class="pick">' + (on ? "✓" : "") + "</span>" : '<span class="star" data-un="shot" data-id="' + esc(s.id) + '" title="Unmark">⭐</span>') + "</div>";
      }).join("") + "</div></div>";
  }
  if (d.days.length || d.hours.length) {
    html += '<div class="card"><h3>Folders</h3>' +
      d.days.map((f) => '<div class="row"><span class="call-ic">📅</span><div class="grow"><div class="t1">' + esc(f.label || fmtDay(new Date(f.day + "T12:00:00").getTime())) + '</div><div class="t2">Day folder · ' + esc(f.day) + "</div></div>" + unbtn("day", f.day) + "</div>").join("") +
      d.hours.map((x) => '<div class="row"><span class="call-ic">🕐</span><div class="grow"><div class="t1">' + esc(x.label || new Date(x.hourStart).toLocaleTimeString([], { hour: "numeric" })) + '</div><div class="t2">Hour folder · ' + esc(fmtDay(x.hourStart)) + "</div></div>" + unbtn("hour", x.hourStart) + "</div>").join("") + "</div>";
  }
  if (d.chats.length) {
    html += '<div class="card"><h3>Chats · ' + d.chats.length + "</h3>" + d.chats.map((c) => '<div class="row tap" data-chat="' + esc(c.conv || "") + '">' + avatar(c.conv || "?", 34) +
      '<div class="grow"><div class="t1">' + esc(c.conv || "Chat") + '</div><div class="t2">' + esc(c.app || "") + "</div></div>" + unbtn("chat", c.id) + "</div>").join("") + "</div>";
  }
  if (d.calls.length || d.apps.length) {
    html += '<div class="card"><h3>Calls · ' + (d.calls.length + d.apps.length) + "</h3>" +
      d.calls.map((c) => '<div class="row tap" data-call="' + esc(c.id) + '"><span class="call-ic">📞</span><div class="grow"><div class="t1">' + esc(c.name || c.number || "Unknown") + '</div><div class="t2">' +
        esc((c.type || "") + " · " + fmtDateTime(c.time || 0) + (c.type !== "missed" ? " · " + fmtDur(c.duration) : "")) + "</div></div>" + unbtn("call", c.id) + "</div>").join("") +
      d.apps.map((c) => '<div class="row tap" data-app="' + esc(c.id) + '"><span class="call-ic">' + appEmoji(c.package) + '</span><div class="grow"><div class="t1">' + esc(c.contact || "Unknown") + '</div><div class="t2">' +
        esc((c.app || "") + " · " + fmtDateTime(c.time || 0)) + "</div></div>" + unbtn("app", c.id) + "</div>").join("") + "</div>";
  }
  box.innerHTML = html;
  const sb = $("#imSelShots", S.el); if (sb) sb.onclick = () => { S.sel.on = !S.sel.on; S.sel.set.clear(); render(); };
  paintBar();
  box.onclick = onClick;
}

function paintBar() {
  if (!S.sel.on) { removeSelectBar(S.el); return; }
  const n = S.sel.set.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" },
      { key: "unmark", label: icon("star", 15) + " Unmark", disabled: !n },
      { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: selAction,
  });
}

async function selAction(a) {
  const dev = S.ctx.dev;
  if (a === "all") {
    const allOn = S.d.shots.length && S.d.shots.every((s) => S.sel.set.has(s.id));
    S.d.shots.forEach((s) => allOn ? S.sel.set.delete(s.id) : S.sel.set.add(s.id));
    render(); return;
  }
  const ids = [...S.sel.set]; if (!ids.length) return;
  const chosen = S.d.shots.filter((s) => S.sel.set.has(s.id));
  if (a === "unmark") {
    // optimistic: drop them from the list now, sync in the background
    S.d.shots = S.d.shots.filter((s) => !S.sel.set.has(s.id));
    S.sel.set.clear(); toast("Unmarked " + ids.length);
    render();
    Promise.all(ids.map((id) => setShotImportant(dev, id, false))).catch(() => {});
    [...S.ctx.cache.keys()].filter((x) => /^(shots:|hours)/.test(x)).forEach((x) => S.ctx.cache.delete(x));
    return;
  }
  if (a === "del") {
    if (!(await confirmBox({ title: "Delete " + ids.length + " screenshot" + (ids.length === 1 ? "" : "s") + "?", message: "They are unmarked and moved to the recycle bin (restorable for 7 days).", okText: "Delete" }))) return;
    S.d.shots = S.d.shots.filter((s) => !S.sel.set.has(s.id));
    S.sel.set.clear(); render(); busy(true, "Deleting…");
    try {
      chosen.forEach((s) => (s.important = false));
      await Promise.all(chosen.map((s) => setShotImportant(dev, s.id, false)));
      await deleteShots(dev, chosen);
      [...S.ctx.cache.keys()].filter((x) => /^(shots:|hours)/.test(x)).forEach((x) => S.ctx.cache.delete(x));
      toast("Moved " + chosen.length + " to the recycle bin");
    } catch (e) { toast("Delete failed: " + e.message); } finally { busy(false); }
  }
}

async function onClick(e) {
  const un = e.target.closest("[data-un]");
  if (un) {
    e.stopPropagation();
    const k = un.dataset.un, id = un.dataset.id, dev = S.ctx.dev;
    // optimistic remove + background write
    if (k === "shot") { S.d.shots = S.d.shots.filter((x) => x.id !== id); setShotImportant(dev, id, false).catch(() => {}); }
    else if (k === "call" || k === "app") { S.d[k === "app" ? "apps" : "calls"] = S.d[k === "app" ? "apps" : "calls"].filter((x) => x.id !== id); setCallImportant(dev, k === "app" ? "app" : "phone", id, false).catch(() => {}); }
    else if (k === "chat") { const c = S.d.chats.find((x) => x.id === id); S.d.chats = S.d.chats.filter((x) => x.id !== id); if (c) setChatImportant(dev, { key: c.key }, false).catch(() => {}); }
    else if (k === "hour") { S.d.hours = S.d.hours.filter((x) => String(x.hourStart) !== id); setHourImportant(dev, +id, false).catch(() => {}); }
    else if (k === "day") { S.d.days = S.d.days.filter((x) => x.day !== id); setDayImportant(dev, id, false).catch(() => {}); }
    [...S.ctx.cache.keys()].filter((x) => /^(shots:|hours|dayflags|chatflags|calls:)/.test(x)).forEach((x) => S.ctx.cache.delete(x));
    toast("Unmarked"); render();
    return;
  }
  const shot = e.target.closest("[data-shot]");
  if (shot) {
    const id = shot.dataset.shot;
    if (S.sel.on) { if (S.sel.set.has(id)) S.sel.set.delete(id); else S.sel.set.add(id); shot.classList.toggle("sel"); shot.querySelector(".pick").textContent = S.sel.set.has(id) ? "✓" : ""; paintBar(); return; }
    openViewer(S.d.shots.findIndex((x) => x.id === id)); return;
  }
  const chat = e.target.closest("[data-chat]");
  if (chat) { S.ctx.cache.set("chatSearch", chat.dataset.chat); S.ctx.go("chats"); return; }
  const call = e.target.closest("[data-call]");
  if (call) { const c = S.d.calls.find((x) => x.id === call.dataset.call); openHistory(S.ctx, { name: c.name, number: c.number }); return; }
  const app = e.target.closest("[data-app]");
  if (app) { const c = S.d.apps.find((x) => x.id === app.dataset.app); openHistory(S.ctx, { name: c.contact }); }
}

/** Full-screen viewer with prev/next across the important screenshots + unmark/delete. */
async function openViewer(start) {
  const list = S.d.shots; if (!list.length || start < 0) return;
  let cur = start;
  const lb = h('<div class="lb"><span class="spin"></span><img alt="">' +
    '<button class="lb-btn x" title="Close">' + icon("x", 20) + '</button>' +
    '<button class="lb-btn prev" title="Previous">' + icon("left", 22) + '</button>' +
    '<button class="lb-btn next" title="Next">' + icon("right", 22) + '</button>' +
    '<button class="lb-btn imp" title="Unmark important">' + icon("star", 20) + '</button>' +
    '<button class="lb-btn del" title="Delete">' + icon("trash", 20) + '</button>' +
    '<div class="info"></div></div>');
  document.body.appendChild(lb);
  const img = lb.querySelector("img"), spin = lb.querySelector(".spin");
  const close = () => { document.removeEventListener("keydown", key); lb.remove(); };
  function key(e) { if (e.key === "Escape") close(); else if (e.key === "ArrowLeft") show(cur - 1); else if (e.key === "ArrowRight") show(cur + 1); }
  document.addEventListener("keydown", key);
  async function show(i) {
    if (i < 0 || i >= list.length) return;
    cur = i; const s = list[cur]; spin.style.display = ""; img.src = "";
    lb.querySelector(".info").textContent = fmtDateTime(s.time || 0) + "  (" + (cur + 1) + "/" + list.length + ")";
    let src = fullSrc(s);
    if (!src) { try { const dd = await getDoc(doc(db, "devices", S.ctx.dev, "screenFull", s.id)); if (dd.exists()) src = "data:image/" + (dd.data().fmt || "webp") + ";base64," + dd.data().image; } catch (e) {} }
    img.onload = () => { spin.style.display = "none"; }; img.onerror = () => { spin.style.display = "none"; };
    img.src = src || thumbSrc(s);
  }
  lb.querySelector(".x").onclick = close;
  lb.querySelector(".prev").onclick = () => show(cur - 1);
  lb.querySelector(".next").onclick = () => show(cur + 1);
  lb.addEventListener("click", (e) => { if (e.target === lb) close(); });
  lb.querySelector(".imp").onclick = () => {
    const s = list[cur]; setShotImportant(S.ctx.dev, s.id, false).catch(() => {});
    S.d.shots = S.d.shots.filter((x) => x.id !== s.id); toast("Unmarked");
    if (!S.d.shots.length) { close(); render(); return; }
    render(); show(Math.min(cur, S.d.shots.length - 1));
  };
  lb.querySelector(".del").onclick = async () => {
    const s = list[cur];
    if (!(await confirmBox({ title: "Delete this screenshot?", message: "It is unmarked and moved to the recycle bin (restorable 7 days).", okText: "Delete" }))) return;
    s.important = false; setShotImportant(S.ctx.dev, s.id, false).catch(() => {});
    deleteShots(S.ctx.dev, [s]).catch(() => {});
    S.d.shots = S.d.shots.filter((x) => x.id !== s.id); toast("Moved to recycle bin");
    if (!S.d.shots.length) { close(); render(); return; }
    render(); show(Math.min(cur, S.d.shots.length - 1));
  };
  show(cur);
}

export function unmount() { document.querySelectorAll(".lb, .modal").forEach((x) => x.remove()); S = null; }

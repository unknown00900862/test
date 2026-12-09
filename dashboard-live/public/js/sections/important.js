import { db, sub, doc, getDoc, getDocs, query, where, limit } from "../fb.js";
import { $, esc, h, fmtDateTime, fmtDay, fmtDur, appEmoji, thumbSrc, fullSrc, avatar, loading, empty, errorBox, toast } from "../util.js";
import { setShotImportant, setCallImportant, setChatImportant, setHourImportant, setDayImportant } from "../actions.js";
import { openHistory } from "./calls.js";
import { icon } from "../icons.js";

let S = null;

export async function mount(view, ctx) {
  S = { ctx, el: null };
  S.el = h('<div><div class="page-h"><h2>Important</h2><span class="muted small">Everything you marked, in one place. ⭐ items are never deleted by folder or bulk deletes.</span></div><div id="imBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  const dev = ctx.dev, q = (coll) => getDocs(query(sub(dev, coll), where("important", "==", true), limit(300))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))).catch(() => []);
  try {
    const [shots, calls, apps, chats, hours, flags] = await Promise.all([q("screens"), q("callLogs"), q("appCalls"), q("chatFlags"), q("hours"), q("flags")]);
    if (!S) return;
    S.d = { shots: shots.sort((a, b) => (b.time || 0) - (a.time || 0)), calls, apps, chats, hours, days: flags.filter((f) => f.id.startsWith("day_")) };
    render();
  } catch (e) { $("#imBody", S.el).innerHTML = errorBox(e); }
}

function render() {
  const d = S.d, box = $("#imBody", S.el);
  const total = d.shots.length + d.calls.length + d.apps.length + d.chats.length + d.hours.length + d.days.length;
  if (!total) { box.innerHTML = empty("⭐", "Nothing marked important yet. Use ☆ / ⭐ on screenshots, folders, chats and calls."); return; }
  const unbtn = (kind, id) => '<button class="small ghost" data-un="' + kind + '" data-id="' + esc(id) + '">' + icon("star", 14) + ' Unmark</button>';
  let html = "";
  if (d.shots.length) {
    html += '<div class="card"><h3>Screenshots · ' + d.shots.length + '</h3><div class="shots">' + d.shots.map((s) =>
      '<div class="shot" data-shot="' + esc(s.id) + '"><img class="ok" loading="lazy" src="' + esc(thumbSrc(s)) + '" alt=""><div class="cap"><span>' + esc(fmtDateTime(s.time || 0)) +
      '</span></div><span class="star" data-un="shot" data-id="' + esc(s.id) + '" title="Unmark">⭐</span></div>').join("") + "</div></div>";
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
  box.onclick = async (e) => {
    const un = e.target.closest("[data-un]");
    if (un) {
      e.stopPropagation();
      const k = un.dataset.un, id = un.dataset.id, dev = S.ctx.dev;
      try {
        if (k === "shot") { await setShotImportant(dev, id, false); S.d.shots = S.d.shots.filter((x) => x.id !== id); }
        else if (k === "call" || k === "app") { await setCallImportant(dev, k === "app" ? "app" : "phone", id, false); S.d[k === "app" ? "apps" : "calls"] = S.d[k === "app" ? "apps" : "calls"].filter((x) => x.id !== id); }
        else if (k === "chat") { const c = S.d.chats.find((x) => x.id === id); await setChatImportant(dev, { key: c.key }, false); S.d.chats = S.d.chats.filter((x) => x.id !== id); }
        else if (k === "hour") { await setHourImportant(dev, +id, false); S.d.hours = S.d.hours.filter((x) => String(x.hourStart) !== id); }
        else if (k === "day") { await setDayImportant(dev, id, false); S.d.days = S.d.days.filter((x) => x.day !== id); }
        [...S.ctx.cache.keys()].filter((x) => /^(shots:|hours|dayflags|chatflags|calls:)/.test(x)).forEach((x) => S.ctx.cache.delete(x));
        toast("Unmarked"); render();
      } catch (err) { toast(err.message); }
      return;
    }
    const shot = e.target.closest("[data-shot]");
    if (shot) { const s = S.d.shots.find((x) => x.id === shot.dataset.shot); openImage(s); return; }
    const chat = e.target.closest("[data-chat]");
    if (chat) { S.ctx.cache.set("chatSearch", chat.dataset.chat); S.ctx.go("chats"); return; }
    const call = e.target.closest("[data-call]");
    if (call) { const c = S.d.calls.find((x) => x.id === call.dataset.call); openHistory(S.ctx, { name: c.name, number: c.number }); return; }
    const app = e.target.closest("[data-app]");
    if (app) { const c = S.d.apps.find((x) => x.id === app.dataset.app); openHistory(S.ctx, { name: c.contact }); }
  };
}

async function openImage(s) {
  const lb = h('<div class="lb"><span class="spin"></span><img alt=""><button class="lb-btn x">' + icon("x", 20) + '</button><div class="info">' + esc(fmtDateTime(s.time || 0)) + "</div></div>");
  document.body.appendChild(lb);
  const close = () => lb.remove();
  lb.querySelector(".x").onclick = close; lb.onclick = (e) => { if (e.target === lb) close(); };
  let src = fullSrc(s);
  if (!src) { try { const d = await getDoc(doc(db, "devices", S.ctx.dev, "screenFull", s.id)); if (d.exists()) src = "data:image/" + (d.data().fmt || "webp") + ";base64," + d.data().image; } catch (e) {} }
  const img = lb.querySelector("img"); img.src = src || thumbSrc(s); lb.querySelector(".spin").remove();
}

export function unmount() { document.querySelectorAll(".lb, .modal").forEach((x) => x.remove()); S = null; }

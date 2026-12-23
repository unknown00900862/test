import { sub, getDocs, query, where, orderBy, limit } from "../fb.js";
import { $, esc, h, fmtTime, fmtDay, fmtMin, startOfDay, appEmoji, loading, empty, errorBox } from "../util.js";
import { openApp } from "../appdetail.js";

let S = null;

export async function mount(view, ctx) {
  S = { ctx, day: startOfDay(), el: null };
  const days = [...Array(7)].map((_, i) => startOfDay(Date.now() - i * 86400000));
  S.el = h('<div><div class="page-h"><h2>App usage</h2></div><div class="chips" id="acDays" style="margin-bottom:12px">' +
    days.map((d, i) => '<span class="chip' + (i === 0 ? " on" : "") + '" data-d="' + d + '">' + esc(fmtDay(d)) + "</span>").join("") +
    '</div><div id="acBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  $("#acDays", S.el).onclick = (e) => {
    const c = e.target.closest("[data-d]"); if (!c) return;
    S.day = +c.dataset.d; S.el.querySelectorAll("[data-d]").forEach((x) => x.classList.toggle("on", x === c)); show();
  };
  show();
}

async function show() {
  const box = $("#acBody", S.el), mine = S, day = S.day, key = "act:" + day;
  let d = S.ctx.cache.get(key);
  if (d === undefined) {
    box.innerHTML = loading();
    try {
      // The newest usage snapshot taken before the end of that day = that day's final totals.
      const snap = await getDocs(query(sub(S.ctx.dev, "activity"), where("time", "<", day + 86400000), orderBy("time", "desc"), limit(1)));
      d = snap.empty ? null : snap.docs[0].data();
      if (d && d.dayStart && Math.abs(d.dayStart - day) > 3 * 3600000) d = null;   // belongs to another day
    } catch (e) { if (S === mine) box.innerHTML = errorBox(e); return; }
    if (day !== startOfDay()) S.ctx.cache.set(key, d);   // past days never change
  }
  if (S !== mine || S.day !== day) return;
  if (!d) { box.innerHTML = empty("📱", "No app usage recorded for this day."); return; }
  const apps = (d.apps || []).filter((a) => (a.minutes || 0) > 0);
  const total = apps.reduce((a, x) => a + (x.minutes || 0), 0), max = Math.max(1, ...apps.map((a) => a.minutes || 0));
  const sessions = (d.sessions || []).slice().sort((a, b) => (b.start || 0) - (a.start || 0));
  box.innerHTML = '<div class="grid2"><div class="card"><h3>Screen time · ' + esc(fmtMin(total)) + "</h3>" +
    (apps.length ? apps.map((a) => '<div class="ac-app tap" data-ap="' + esc(a.package || "") + '"><div style="display:flex;justify-content:space-between;gap:8px"><span>' +
      appEmoji(a.package) + " " + esc(a.app || a.package) + '</span><span class="muted small">' + esc(fmtMin(a.minutes)) + " ›</span></div>" +
      '<div class="bar"><span style="width:' + Math.round((a.minutes / max) * 100) + '%"></span></div></div>').join("") : '<div class="muted">No usage.</div>') +
    '<div class="muted small" style="margin-top:8px">Tap an app to see its screenshots, websites and chats · updated ' + esc(fmtTime(d.time || 0)) + "</div></div>" +
    '<div class="card timeline"><h3>When each app was used</h3>' +
    (sessions.length ? sessions.map((s) => '<div class="row tap" data-ap="' + esc(s.package || "") + '"><span class="call-ic">' + appEmoji(s.package) + "</span>" +
      '<div class="grow"><div class="t1">' + esc(s.app || s.package) + '</div><div class="t2">' + esc(fmtTime(s.start) + " – " + fmtTime(s.end)) + "</div></div>" +
      '<div class="r">' + esc(fmtMin(s.minutes || Math.round((s.end - s.start) / 60000))) + "</div></div>").join("")
      : '<div class="muted">No sessions recorded.</div>') + "</div></div>";
  box.onclick = (e) => {
    const t = e.target.closest("[data-ap]"); if (!t || !t.dataset.ap) return;
    const pkg = t.dataset.ap;
    const app = (apps.find((a) => a.package === pkg) || sessions.find((s) => s.package === pkg) || {}).app;
    openApp(S.ctx, { pkg, app, day, minutes: (apps.find((a) => a.package === pkg) || {}).minutes,
      sessions: (d.sessions || []).filter((s) => s.package === pkg) });
  };
}

export function unmount() { S = null; }

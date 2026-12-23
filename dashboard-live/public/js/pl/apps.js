// Parent Link: Installed applications + Hidden/restricted applications + per-app controls.
// The four controls are kept distinct on purpose (see the help text in the app sheet):
//   Hide from app drawer  — Parent Link Launcher leaves it out; the app keeps running.
//   Block                 — can't be opened (system suspension on Device Owner phones,
//                           otherwise the Parent Link block screen).
//   Disable               — Device Owner only: hidden everywhere and cannot run at all.
//   Limits / allowed hours / install approval.
import { $, esc, h, loading, empty, errorBox, toast, confirmBox, sheet, timeAgo, fmtDay } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

const UI = { q: "", filter: "all" };
const FILTERS = [["all", "All"], ["user", "Downloaded"], ["new", "New (7 days)"], ["restricted", "Restricted"], ["removed", "Removed"]];

const iconImg = (a, sz = 40) => a.icon
  ? '<img class="pl-appic" width="' + sz + '" height="' + sz + '" alt="" src="data:image/png;base64,' + a.icon + '">'
  : '<span class="pl-appic ph" style="width:' + sz + "px;height:" + sz + 'px">' + esc((a.label || "?")[0]) + "</span>";

function isRestricted(rules, a) { return D.appFlags(rules, a).length > 0; }

// ---------------------------------------------------------------- installed list
export function renderInstalled(ctx) {
  ctx.needApps();
  const { body, S } = ctx;
  if (!body.querySelector("#plAppsList")) {
    body.innerHTML = '<div class="card"><div class="toolbar">' +
      '<input type="search" id="plAppQ" placeholder="Search apps or package names">' +
      '<button class="small" id="plAppRefresh">' + icon("refresh", 14) + " Refresh from phone</button></div>" +
      '<div class="chips" id="plAppF"></div><div id="plAppsList" style="margin-top:8px"></div></div>';
    const q = $("#plAppQ", body); q.value = UI.q;
    q.oninput = () => { UI.q = q.value; paintList(ctx); };
    $("#plAppF", body).onclick = (e) => { const c = e.target.closest("[data-f]"); if (!c) return; UI.filter = c.dataset.f; paintList(ctx); };
    $("#plAppRefresh", body).onclick = async () => {
      await D.sendAction(ctx.cid, D.A.REFRESH_APPS); toast("Asked the phone to resend its app list");
    };
    body.onclick = (e) => { const r = e.target.closest("[data-pkg]"); if (r && r.closest("#plAppsList")) openApp(ctx, r.dataset.pkg); };
  }
  paintList(ctx);
}

function paintList(ctx) {
  const { body, S, rules } = ctx;
  const host = $("#plAppsList", body); if (!host) return;
  $("#plAppF", body).innerHTML = FILTERS.map(([k, l]) => '<span class="chip' + (UI.filter === k ? " on" : "") + '" data-f="' + k + '">' + esc(l) + "</span>").join("");
  if (S.apps === null) { host.innerHTML = loading("Loading apps from the phone…"); return; }
  if (S.appsErr) { host.innerHTML = errorBox(S.appsErr); return; }
  const weekAgo = Date.now() - 7 * 86400000, q = UI.q.trim().toLowerCase();
  let list = S.apps.filter((a) => {
    const removed = a.state === "removed";
    if (UI.filter === "removed") return removed;
    if (removed) return false;
    if (UI.filter === "user") return !a.system;
    if (UI.filter === "new") return (a.installedAtMs || 0) > weekAgo;
    if (UI.filter === "restricted") return isRestricted(rules, a);
    return true;
  });
  if (q) list = list.filter((a) => (a.label || "").toLowerCase().includes(q) || (a.packageName || a.id).toLowerCase().includes(q));
  list.sort((a, b) => (a.label || "").localeCompare(b.label || ""));
  if (!S.apps.length) { host.innerHTML = empty("📱", "No apps reported yet. Apps appear a minute after the phone pairs (it must be online)."); return; }
  if (!list.length) { host.innerHTML = empty("🔍", "No apps match this filter."); return; }
  host.innerHTML = '<div class="muted small" style="padding:4px 6px">' + list.length + " app" + (list.length === 1 ? "" : "s") + "</div>" +
    list.map((a) => {
      const flags = D.appFlags(rules, a);
      const st = a.state === "removed" ? '<span class="badge">Removed ' + esc(a.removedAtMs ? timeAgo(a.removedAtMs) : "") + "</span>" : "";
      return '<div class="row tap" data-pkg="' + esc(a.packageName || a.id) + '">' + iconImg(a) +
        '<div class="grow"><div class="t1">' + esc(a.label || a.id) + "</div>" +
        '<div class="t2">' + esc(a.packageName || a.id) + (a.versionName ? " · v" + esc(a.versionName) : "") +
        (a.installedAtMs ? " · installed " + esc(fmtDay(a.installedAtMs)) : "") + "</div></div>" +
        '<div class="pl-flags">' + st + flags.map(([l, c]) => '<span class="badge ' + c + '">' + esc(l) + "</span>").join("") +
        (!flags.length && !st ? '<span class="badge ok">Allowed</span>' : "") + "</div></div>";
    }).join("");
}

// ---------------------------------------------------------------- hidden & restricted
export function renderRestricted(ctx) {
  ctx.needApps();
  const { body, S, rules, child } = ctx;
  if (S.apps === null) { body.innerHTML = loading("Loading apps…"); return; }
  const byPkg = new Map(S.apps.map((a) => [a.packageName || a.id, a]));
  const appOf = (p) => byPkg.get(p) || { packageName: p, label: p };
  const pending = S.apps.filter((a) => a.approval === "pending" && !(rules.approvedPackages || []).includes(a.packageName || a.id) && a.state !== "removed");
  const groups = [
    ["hiddenPackages", "Hidden from the app drawer", "Not shown in the Parent Link Launcher. The app keeps running in the background and can still notify.", "Show in drawer"],
    ["blockedPackages", "Blocked", "Can't be opened.", "Unblock"],
    ["disabledPackages", "Disabled (Device Owner)", "Hidden everywhere and can't run, including background services.", "Enable"],
  ];
  const isDO = child && child.deviceOwner;
  const launcherNote = rules.kidLauncher
    ? (child && child.kidLauncherActive ? '<span class="badge ok">Parent Link Launcher active</span>' : '<span class="badge warn">Launcher on, but not yet the phone\'s home app</span>')
    : '<span class="badge warn">Parent Link Launcher is off — hidden apps still show in the phone\'s own launcher</span> <button class="small" data-kl="1">Turn on launcher</button>';

  let out = '<div class="card pl-explain"><h3>How hiding works</h3><p class="muted small">Android doesn\'t let an app make other apps invisible. Parent Link hides apps by using its own home screen, the <b>Parent Link Launcher</b>: hidden apps are left out of its app drawer but keep running normally. ' +
    (isDO ? "This phone is <b>Device Owner</b>–managed, so the launcher is pinned and the child can't switch to another one." : "On phones that aren't Device Owner–managed, the child picks the launcher as the home app, and you're alerted if they switch away.") +
    "</p>" + launcherNote + "</div>";

  groups.forEach(([list, title, desc, undo]) => {
    const pkgs = rules[list] || [];
    out += '<div class="card"><h3>' + esc(title) + " · " + pkgs.length + '</h3><p class="muted small" style="margin-top:-6px">' + esc(desc) + "</p>" +
      (pkgs.length ? pkgs.map((p) => { const a = appOf(p);
        return '<div class="row">' + iconImg(a, 34) + '<div class="grow"><div class="t1">' + esc(a.label || p) + '</div><div class="t2">' + esc(p) + "</div></div>" +
          '<button class="small" data-undo="' + list + '" data-p="' + esc(p) + '">' + esc(undo) + "</button></div>"; }).join("")
        : '<div class="muted small" style="padding:6px">None</div>') + "</div>";
  });

  const limits = Object.entries(rules.appLimits || {}), sched = Object.entries(rules.appSchedules || {});
  out += '<div class="card"><h3>Time limits & allowed hours · ' + (limits.length + sched.length) + "</h3>" +
    (limits.length + sched.length ? limits.map(([p, m]) => { const a = appOf(p);
      return '<div class="row">' + iconImg(a, 34) + '<div class="grow"><div class="t1">' + esc(a.label || p) + '</div><div class="t2">' + m + ' min per day</div></div><button class="small" data-unlimit="' + esc(p) + '">Remove limit</button></div>'; }).join("") +
      sched.map(([p, w]) => { const a = appOf(p);
        return '<div class="row">' + iconImg(a, 34) + '<div class="grow"><div class="t1">' + esc(a.label || p) + '</div><div class="t2">Allowed ' + D.hm(w.startMinuteOfDay) + "–" + D.hm(w.endMinuteOfDay) + "</div></div>" +
          '<button class="small" data-unsched="' + esc(p) + '">Remove hours</button></div>'; }).join("")
      : '<div class="muted small" style="padding:6px">None</div>') + "</div>";

  out += '<div class="card"><h3>Waiting for install approval · ' + pending.length + "</h3>" +
    (pending.length ? pending.map((a) => '<div class="row">' + iconImg(a, 34) + '<div class="grow"><div class="t1">' + esc(a.label) + '</div><div class="t2">' + esc(a.packageName) + "</div></div>" +
      '<button class="small primary" data-approve="' + esc(a.packageName) + '">Approve</button></div>').join("")
      : '<div class="muted small" style="padding:6px">None</div>') + "</div>";

  body.innerHTML = out;
  body.onclick = async (e) => {
    const t = e.target.closest("button"); if (!t) return;
    const cid = ctx.cid;
    try {
      if (t.dataset.kl) { await D.setRule(cid, ["kidLauncher"], true, { change: "Parent Link Launcher on" }); toast("Launcher turned on"); }
      else if (t.dataset.undo) { await D.setPkgInList(cid, t.dataset.undo, t.dataset.p, false, appOf(t.dataset.p).label); toast("Restored — waiting for the phone to confirm"); }
      else if (t.dataset.unlimit) { await D.setPkgMap(cid, "appLimits", t.dataset.unlimit, null, appOf(t.dataset.unlimit).label); toast("Limit removed"); }
      else if (t.dataset.unsched) { await D.setPkgMap(cid, "appSchedules", t.dataset.unsched, null, appOf(t.dataset.unsched).label); toast("Allowed hours removed"); }
      else if (t.dataset.approve) { await D.setPkgInList(cid, "approvedPackages", t.dataset.approve, true, appOf(t.dataset.approve).label); toast("Approved"); }
    } catch (err) { toast("Couldn't save: " + err.message); }
  };
}

// ---------------------------------------------------------------- per-app sheet
function openApp(ctx, pkg) {
  const S = ctx.S;
  const a = (S.apps || []).find((x) => (x.packageName || x.id) === pkg) || { packageName: pkg, label: pkg };
  const sh = sheet(a.label || pkg, '<div id="plAppSheet"></div>');
  const host = sh.el.querySelector("#plAppSheet");

  const paint = () => {
    const child = (S.children || []).find((c) => c.id === ctx.cid) || ctx.child;
    const rules = D.rulesOf(child), isDO = !!(child && child.deviceOwner);
    const inL = (l) => (rules[l] || []).includes(pkg);
    const limit = (rules.appLimits || {})[pkg] || 0;
    const w = (rules.appSchedules || {})[pkg];
    const lastAct = (S.actions || []).find((x) => x.payload && x.payload.package === pkg);
    const pending = a.approval === "pending" && !inL("approvedPackages");
    host.innerHTML =
      '<div class="pl-apphead">' + iconImg(a, 52) + '<div class="grow"><div class="t1">' + esc(a.label || pkg) + '</div><div class="muted small">' + esc(pkg) + "</div>" +
      '<div class="muted small">' + [a.versionName ? "v" + esc(a.versionName) : "", a.installedAtMs ? "installed " + esc(fmtDay(a.installedAtMs)) : "", a.installer ? "from " + esc(a.installer) : "", a.system ? "system app" : ""].filter(Boolean).join(" · ") + "</div></div></div>" +
      (pending ? '<div class="pl-banner warn">' + icon("clock", 16) + '<div class="grow">Installed recently and waiting for your approval.</div><button class="small primary" data-x="approve">Approve</button></div>' : "") +
      toggle("block", "Block", "Can't be opened. " + (isDO ? "Enforced by Android (Device Owner)." : "Enforced by the Parent Link block screen."), inL("blockedPackages")) +
      toggle("hide", "Hide from app drawer", "Left out of the Parent Link Launcher; the app keeps running and its background services aren't stopped." + (rules.kidLauncher ? "" : " Turns on the Parent Link Launcher."), inL("hiddenPackages")) +
      toggle("disable", "Disable completely", isDO ? "Hidden everywhere and can't run (Android setApplicationHidden). Background services stop." : "Needs a Device Owner–enrolled phone.", inL("disabledPackages"), !isDO && !inL("disabledPackages")) +
      '<div class="pl-ctl"><div class="grow"><div class="t1">Daily time limit</div><div class="muted small">Blocks the app after this much use each day.</div></div>' +
      '<select id="plLimit">' + [0, 15, 30, 45, 60, 90, 120, 180, 240].map((m) => '<option value="' + m + '"' + (m === limit ? " selected" : "") + ">" + (m ? m + " min" : "No limit") + "</option>").join("") +
      (limit && ![15, 30, 45, 60, 90, 120, 180, 240].includes(limit) ? '<option value="' + limit + '" selected>' + limit + " min</option>" : "") + "</select></div>" +
      '<div class="pl-ctl"><div class="grow"><div class="t1">Allowed hours</div><div class="muted small">Outside these hours the app is blocked.</div></div>' +
      '<label class="pl-switch"><input type="checkbox" id="plSchedOn"' + (w ? " checked" : "") + "><span></span></label></div>" +
      '<div class="pl-sched' + (w ? "" : " hidden") + '" id="plSched"><input type="time" id="plFrom" value="' + D.hm(w ? w.startMinuteOfDay : 480) + '"> to <input type="time" id="plTo" value="' + D.hm(w ? w.endMinuteOfDay : 1200) + '">' +
      '<div class="chips" id="plDays">' + ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d, i) => '<span class="chip' + (!w || (w.days || []).includes(i + 1) ? " on" : "") + '" data-d="' + (i + 1) + '">' + d + "</span>").join("") + "</div>" +
      '<button class="small primary" data-x="sched">Save hours</button></div>' +
      '<div class="pl-ctl"><div class="grow"><div class="t1">Uninstall</div><div class="muted small">' + (isDO ? "Removed by Android without a prompt (Device Owner)." : "Your child sees Android's confirmation and must accept it.") + "</div></div>" +
      '<button class="small danger" data-x="uninstall"' + (a.state === "removed" ? " disabled" : "") + ">Request uninstall</button></div>" +
      (lastAct ? '<div class="muted small pl-last">Last change: ' + esc(lastAct.payload.change || D.ACTION_LABEL[lastAct.type] || "") + " · " + statusText(lastAct) + "</div>" : "");
    host.querySelector("#plSchedOn").onchange = async (e) => {
      host.querySelector("#plSched").classList.toggle("hidden", !e.target.checked);
      if (!e.target.checked && w) await save(() => D.setPkgMap(ctx.cid, "appSchedules", pkg, null, a.label), "Allowed hours removed");
    };
    host.querySelector("#plLimit").onchange = (e) => {
      const m = Number(e.target.value);
      save(() => D.setPkgMap(ctx.cid, "appLimits", pkg, m > 0 ? m : null, a.label), m ? "Limit set to " + m + " min/day" : "Limit removed");
    };
    host.querySelector("#plDays").onclick = (e) => { const c = e.target.closest("[data-d]"); if (c) c.classList.toggle("on"); };
  };

  const save = async (fn, msg) => { try { await fn(); toast(msg + " — waiting for the phone to confirm"); } catch (e) { toast("Couldn't save: " + e.message); } };

  // Toggles react to `change` (a click on a <label> would otherwise fire twice).
  host.onchange = (e) => { const t = e.target.closest("[data-t]"); if (t && e.target.type === "checkbox") handle(t); };
  host.onclick = (e) => { const t = e.target.closest("[data-x]"); if (t && !t.disabled) handle(t); };
  const handle = async (t) => {
    const cid = ctx.cid, child = (S.children || []).find((c) => c.id === cid) || ctx.child, rules = D.rulesOf(child);
    const on = t.dataset.t ? t.querySelector("input").checked : null;
    if (t.dataset.t === "block") await save(() => D.setPkgInList(cid, "blockedPackages", pkg, on, a.label), on ? "Blocked" : "Unblocked");
    if (t.dataset.t === "hide") await save(async () => {
      if (on && !rules.kidLauncher) await D.setRule(cid, ["kidLauncher"], true, { change: "Parent Link Launcher on" });
      await D.setPkgInList(cid, "hiddenPackages", pkg, on, a.label);
    }, on ? "Hidden from the app drawer" : "Shown in the app drawer");
    if (t.dataset.t === "disable") {
      if (on && !(await confirmBox({ title: "Disable " + (a.label || pkg) + "?", message: "It disappears from the phone and can't run at all (including background services) until you enable it again.", okText: "Disable" }))) { t.querySelector("input").checked = false; return; }
      await save(() => D.setPkgInList(cid, "disabledPackages", pkg, on, a.label), on ? "Disabled" : "Enabled");
    }
    if (t.dataset.x === "approve") await save(() => D.setPkgInList(cid, "approvedPackages", pkg, true, a.label), "Approved");
    if (t.dataset.x === "sched") {
      const from = D.parseHm(host.querySelector("#plFrom").value), to = D.parseHm(host.querySelector("#plTo").value);
      const days = [...host.querySelectorAll("#plDays .chip.on")].map((c) => Number(c.dataset.d));
      if (from === to || !days.length) { toast("Pick different start/end times and at least one day"); return; }
      await save(() => D.setPkgMap(cid, "appSchedules", pkg, { startMinuteOfDay: from, endMinuteOfDay: to, days }, a.label), "Allowed hours saved");
    }
    if (t.dataset.x === "uninstall") {
      if (!(await confirmBox({ title: "Uninstall " + (a.label || pkg) + "?", message: child && child.deviceOwner ? "The app is removed from the phone." : "Your child will be asked to confirm removing the app on their phone.", okText: "Request uninstall" }))) return;
      await save(() => D.sendAction(cid, D.A.UNINSTALL_APP, { package: pkg, label: a.label || pkg }), "Uninstall requested");
    }
  };
  paint();
  // Live: repaint when rules/actions change while the sheet is open.
  const iv = setInterval(() => { if (!document.body.contains(host)) { clearInterval(iv); return; } const ae = document.activeElement; if (!host.contains(ae) || ae.tagName === "BUTTON") paint(); }, 2500);
}

function toggle(key, title, desc, on, disabled) {
  return '<label class="pl-ctl' + (disabled ? " off" : "") + '" data-t="' + key + '"><div class="grow"><div class="t1">' + esc(title) + '</div><div class="muted small">' + esc(desc) + "</div></div>" +
    '<span class="pl-switch"><input type="checkbox"' + (on ? " checked" : "") + (disabled ? " disabled" : "") + "><span></span></span></label>";
}

function statusText(act) {
  const [l, c] = D.STATUS[act.status] || [act.status, ""];
  return '<span class="badge ' + c + '">' + esc(l) + "</span>" + (act.error ? ' <span class="muted">' + esc(act.error) + "</span>" : act.result ? ' <span class="muted">' + esc(act.result) + "</span>" : "");
}

export function reset() { UI.q = ""; }

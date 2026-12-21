// Parent Link Management — manages child phones running the Parent Link app.
// Separate module: its data lives under families/{parentUid}/children/... and does not touch
// the FamilySafety devices/... data used by the other sections.
import { $, esc, h, loading, empty, errorBox, toast, confirmBox, promptBox, sheet, timeAgo, fmtDateTime } from "../util.js";
import { icon } from "../icons.js";
import * as D from "../pl/data.js";
import * as Apps from "../pl/apps.js";
import * as Req from "../pl/requests.js";
import * as Loc from "../pl/location.js";
import * as Dev from "../pl/device.js";
import * as Act from "../pl/activity.js";
import * as Cloud from "../pl/cloud.js";

let S = null;
const TABS = [
  ["overview", "Overview"], ["apps", "Installed apps"], ["restricted", "Hidden & restricted"],
  ["requests", "Requests"], ["location", "Location"], ["device", "Device & permissions"], ["cloud", "Cloud files"], ["activity", "Activity"],
];
const LS_CHILD = "pl_child", LS_TAB = "pl_tab";

export async function mount(view) {
  if (!D.uid()) { view.innerHTML = errorBox("Not signed in"); return; }
  S = {
    el: null, children: null, cid: localStorage.getItem(LS_CHILD), tab: localStorage.getItem(LS_TAB) || "overview",
    apps: null, requests: [], actions: [], activity: null, unsub: {}, sub: {}, paint,
  };
  S.el = h('<div class="pl"><div class="page-h"><h2>Parent Link</h2><span class="sp"></span>' +
    '<button class="small primary" id="plAdd">' + icon("plus", 15) + " Add device</button></div>" +
    '<div id="plDevices" class="pl-devices"></div>' +
    '<div class="chips pl-tabs" id="plTabs"></div>' +
    '<div id="plBody">' + loading("Loading Parent Link devices…") + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  $("#plAdd", S.el).onclick = () => addDevice();
  $("#plTabs", S.el).onclick = (e) => { const c = e.target.closest("[data-tab]"); if (!c) return; setTab(c.dataset.tab); };
  $("#plDevices", S.el).onclick = (e) => { const c = e.target.closest("[data-cid]"); if (c) selectChild(c.dataset.cid); };

  S.unsub.children = D.watchChildren((list) => {
    if (!S) return;
    S.children = list.sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""));
    if (!S.cid || !S.children.some((c) => c.id === S.cid)) S.cid = S.children[0] ? S.children[0].id : null;
    S.child = S.children.find((c) => c.id === S.cid) || null;
    if (S.cid && !S.unsub.requests) attachChild(S.cid);
    paint();
  }, (e) => { if (S) $("#plBody", S.el).innerHTML = rulesHint(e); });
}

function rulesHint(e) {
  const denied = e && /permission/i.test(e.message || "");
  return denied
    ? empty("🔐", "Access to Parent Link data was refused. Publish the Parent Link Firestore rules (ParentControl/firestore.rules) in the Firebase console, then reload.")
    : errorBox(e);
}

function attachChild(cid) {
  ["requests", "actions", "apps", "activity", "cloud"].forEach((k) => { if (S.unsub[k]) { S.unsub[k](); delete S.unsub[k]; } });
  S.apps = null; S.activity = null; S.requests = []; S.actions = [];
  S.unsub.requests = D.watchRequests(cid, (r) => { if (S && S.cid === cid) { S.requests = r; paint(); } }, () => {});
  S.unsub.actions = D.watchActions(cid, (a) => { if (S && S.cid === cid) { S.actions = a; paint(); } }, () => {});
}

/** Lazily attach the heavier listeners only when a tab needs them. */
export function needApps() {
  if (S.unsub.apps || !S.cid) return;
  const cid = S.cid;
  S.unsub.apps = D.watchApps(cid, (a) => { if (S && S.cid === cid) { S.apps = a; paint(); } }, (e) => { if (S) { S.apps = []; S.appsErr = e; paint(); } });
}
export function needActivity() {
  if (S.unsub.activity || !S.cid) return;
  const cid = S.cid;
  S.unsub.activity = D.watchActivity(cid, (a) => { if (S && S.cid === cid) { S.activity = a; paint(); } }, () => { if (S) { S.activity = []; paint(); } });
}

function selectChild(cid) {
  if (!S || cid === S.cid) return;
  S.cid = cid; localStorage.setItem(LS_CHILD, cid);
  S.child = (S.children || []).find((c) => c.id === cid) || null;
  Object.values(S.sub).forEach((m) => m && m.reset && m.reset());
  attachChild(cid);
  paint(true);
}

function setTab(t) {
  S.tab = t; localStorage.setItem(LS_TAB, t);
  paint(true);
}

/** Repaint header + active tab. `full` rebuilds the tab body (tab/device switch). */
function paint(full) {
  if (!S) return;
  paintDevices();
  const pendingReq = S.requests.filter((r) => r.status === "pending").length;
  $("#plTabs", S.el).innerHTML = S.children && S.children.length ? TABS.map(([k, l]) =>
    '<span class="chip' + (k === S.tab ? " on" : "") + '" data-tab="' + k + '">' + esc(l) +
    (k === "requests" && pendingReq ? ' <span class="n">' + pendingReq + "</span>" : "") + "</span>").join("") : "";
  const body = $("#plBody", S.el);
  if (S.children === null) return;
  if (!S.children.length) { body.innerHTML = welcome(); body.querySelector("#plFirst").onclick = () => addDevice(); return; }
  if (full || body.dataset.tab !== S.tab || body.dataset.cid !== S.cid) {
    body.dataset.tab = S.tab; body.dataset.cid = S.cid;
    body.innerHTML = "";
  }
  const ctx = { S, D, body, child: S.child, cid: S.cid, rules: D.rulesOf(S.child), needApps, needActivity, addDevice, repair };
  try {
    switch (S.tab) {
      case "apps": Apps.renderInstalled(ctx); break;
      case "restricted": Apps.renderRestricted(ctx); break;
      case "requests": Req.render(ctx); break;
      case "location": Loc.render(ctx); break;
      case "device": Dev.render(ctx); break;
      case "cloud": Cloud.render(ctx); break;
      case "activity": Act.render(ctx); break;
      default: renderOverview(ctx);
    }
  } catch (e) { body.innerHTML = errorBox(e); console.error(e); }
}

function paintDevices() {
  const host = $("#plDevices", S.el);
  if (!S.children || !S.children.length) { host.innerHTML = ""; return; }
  host.innerHTML = S.children.map((c) => {
    const st = D.connection(c);
    return '<button class="pl-dev' + (c.id === S.cid ? " on" : "") + '" data-cid="' + esc(c.id) + '">' +
      '<span class="dot ' + (st.key === "online" ? "on" : st.key === "recent" ? "stale" : "") + '"></span>' +
      '<span class="pl-dev-n">' + esc(c.displayName || "Child") + "</span>" +
      '<span class="muted small">' + esc(st.label) + "</span></button>";
  }).join("");
}

function welcome() {
  return '<div class="card pl-welcome"><div class="pl-logo">' + logoSvg(56) + "</div>" +
    "<h3>Connect your first child device</h3>" +
    '<p class="muted">Install <b>Parent Link</b> on your child\'s Android phone, choose "This is my child\'s phone", then scan the QR code you create here.</p>' +
    '<button class="primary" id="plFirst">' + icon("plus", 16) + " Add device</button></div>";
}

// ============================== Overview ==============================

function renderOverview(ctx) {
  const c = ctx.child; if (!c) { ctx.body.innerHTML = loading(); return; }
  const st = D.connection(c), r = ctx.rules, s = c.settings || {};
  const pendingReq = S.requests.filter((x) => x.status === "pending");
  const enf = D.ENFORCEMENT[c.enforcement] || ["Unknown", ""];
  const loc = D.LOC_STATUS[c.locationStatus] || ["Unknown", ""];
  const restricted = new Set([...(r.blockedPackages || []), ...(r.hiddenPackages || []), ...(r.disabledPackages || []),
    ...Object.keys(r.appLimits || {}), ...Object.keys(r.appSchedules || {})]).size;
  const lastAction = S.actions[0];

  ctx.body.innerHTML =
    (!c.childUid ? '<div class="card pl-banner warn">' + icon("link", 18) + '<div class="grow"><b>Waiting for the phone to pair.</b> <span class="muted">Create a new code if the old one expired.</span></div><button class="small primary" data-act="repair">Show pairing code</button></div>' : "") +
    (c.disconnectRequestedAtMs && !c.unenrolledAtMs ? '<div class="card pl-banner warn">' + icon("shield", 18) + '<div class="grow"><b>Your child asked to disconnect this phone.</b> <span class="muted">Review it under Requests.</span></div><button class="small" data-tabgo="requests">Review</button></div>' : "") +
    '<div class="pl-kpis">' +
    kpi(icon("shield", 20), st.label, "Connection", st.cls) +
    kpi(icon("apps", 20), c.appCount != null ? String(c.appCount) : "—", "Installed apps", "") +
    kpi(icon("lock", 20), String(restricted), "Restricted apps", restricted ? "warn" : "ok") +
    kpi(icon("pin", 20), loc[0], "Location sharing", loc[1]) +
    kpi(icon("report", 20), String(pendingReq.length), "Pending requests", pendingReq.length ? "warn" : "ok") +
    "</div>" +
    '<div class="grid2" style="margin-top:14px">' +
    '<div class="card"><h3>Device information</h3><dl class="kv">' +
    kv("Child", esc(c.displayName || "Child") + ' <button class="ghost small" data-act="rename">' + icon("edit", 13) + "</button>") +
    kv("Model", esc(c.model || "—")) +
    kv("Android", c.androidVersion ? esc(c.androidVersion) + " (API " + esc(c.sdkInt) + ")" : "—") +
    kv("Parent Link", esc(c.appVersion || "—")) +
    kv("Device ID", c.deviceId ? '<code>' + esc(String(c.deviceId).slice(0, 8).toUpperCase()) + "…</code>" : "—") +
    kv("Paired", c.pairedAtMs ? esc(fmtDateTime(c.pairedAtMs)) : "—") +
    kv("Management", esc(D.TIER[c.tier] || "Standard")) +
    kv("App rules enforced by", '<span class="badge ' + enf[1] + '">' + esc(enf[0]) + "</span>") +
    kv("Battery", c.batteryPct >= 0 ? esc(c.batteryPct) + "%" : "—") +
    "</dl></div>" +
    '<div class="card"><h3>Connection status</h3><div class="health">' +
    hrow("Status", '<span class="badge ' + st.cls + '">' + esc(st.label) + "</span>") +
    hrow("Last seen", c.lastSeenEpochMs ? esc(timeAgo(c.lastSeenEpochMs)) : "never") +
    hrow("Last status sync", c.lastSyncMs ? esc(timeAgo(c.lastSyncMs)) : "—") +
    hrow("Apps synced", c.appsSyncedAtMs ? esc(timeAgo(c.appsSyncedAtMs)) : "—") +
    hrow("Internet on phone", esc({ wifi: "Wi-Fi", cellular: "Mobile data", ethernet: "Ethernet", offline: "Offline", other: "Connected" }[s.internet] || "—")) +
    hrow("Last action", lastAction ? esc(D.ACTION_LABEL[lastAction.type] || lastAction.type) + " · " + statusBadge(lastAction.status) : "—") +
    '</div><div class="pl-actions">' +
    '<button class="small" data-a="refresh_status">' + icon("refresh", 14) + " Refresh status</button>" +
    '<button class="small" data-a="lock_now">' + icon("lock", 14) + " Lock now</button>" +
    '<button class="small" data-a="locate_now">' + icon("locate", 14) + " Locate now</button>" +
    "</div></div></div>" +
    '<div class="card" style="margin-top:14px"><h3>All connected devices</h3>' +
    S.children.map((x) => {
      const xs = D.connection(x);
      return '<div class="row tap" data-cid="' + esc(x.id) + '"><span class="dot ' + (xs.key === "online" ? "on" : xs.key === "recent" ? "stale" : "") + '"></span>' +
        '<div class="grow"><div class="t1">' + esc(x.displayName || "Child") + '</div><div class="t2">' + esc(x.model || "Not paired yet") +
        (x.lastSeenEpochMs ? " · seen " + esc(timeAgo(x.lastSeenEpochMs)) : "") + "</div></div>" +
        '<span class="badge ' + xs.cls + '">' + esc(xs.label) + "</span></div>";
    }).join("") + "</div>";

  ctx.body.onclick = async (e) => {
    const go = e.target.closest("[data-tabgo]"); if (go) return setTab(go.dataset.tabgo);
    const sel = e.target.closest(".row[data-cid]"); if (sel) return selectChild(sel.dataset.cid);
    const act = e.target.closest("[data-act]");
    if (act && act.dataset.act === "rename") {
      const n = await promptBox({ title: "Child's name", value: c.displayName || "" });
      if (n) { await D.renameChild(c.id, n); toast("Renamed"); }
      return;
    }
    if (act && act.dataset.act === "repair") return repair();
    const a = e.target.closest("[data-a]"); if (!a) return;
    if (a.dataset.a === "lock_now" && !(await confirmBox({ title: "Lock the phone now?", message: "Needs Device admin or Device Owner on the phone.", okText: "Lock", danger: false }))) return;
    await act_(c.id, a.dataset.a);
  };
}

async function act_(cid, type, payload) {
  try { await D.sendAction(cid, type, payload); toast((D.ACTION_LABEL[type] || type) + " sent — the status updates when the phone confirms"); }
  catch (e) { toast("Couldn't send: " + e.message); }
}

const kpi = (ic, v, l, cls) => '<div class="pl-kpi ' + (cls || "") + '"><div class="pl-kpi-ic">' + ic + '</div><div><div class="pl-kpi-v">' + esc(v) + '</div><div class="muted small">' + esc(l) + "</div></div></div>";
const kv = (k, v) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>";
const hrow = (k, v) => "<div><span>" + esc(k) + '</span><span class="muted small">' + v + "</span></div>";
export const statusBadge = (st) => { const [l, c] = D.STATUS[st] || [st || "—", ""]; return '<span class="badge ' + c + '">' + esc(l) + "</span>"; };

// ============================== Pairing ==============================

let _qrP = null;
function loadQr() {
  if (window.qrcode) return Promise.resolve();
  if (!_qrP) _qrP = new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js";
    s.onload = res; s.onerror = () => { _qrP = null; rej(new Error("QR library failed to load")); };
    document.head.appendChild(s);
  });
  return _qrP;
}

async function addDevice() {
  const name = await promptBox({ title: "Add a child device", hint: "Child's name (shown on the phone and here)", okText: "Create code" });
  if (!name) return;
  await showPairing(name, null);
}

async function repair() {
  if (!S || !S.child) return;
  if (S.child.childUid && !(await confirmBox({ title: "Pair a new phone?", message: "The phone currently connected as " + (S.child.displayName || "this child") + " will be disconnected. Rules and history are kept.", okText: "Continue" }))) return;
  await showPairing(S.child.displayName || "Child", S.child.id);
}

async function showPairing(name, existingCid) {
  let p;
  try { p = await D.createPairing(name, existingCid); } catch (e) { toast("Couldn't create a code: " + e.message); return; }
  const sh = sheet("Pair " + name + "'s phone",
    '<div class="pl-pair"><div class="pl-qr" id="plQr">' + loading("Creating QR code…") + "</div>" +
    '<div class="pl-pair-r"><ol class="muted"><li>Install <b>Parent Link</b> on the child\'s phone and open it.</li>' +
    "<li>Choose <b>This is my child's phone</b> → <b>Scan QR code</b>.</li><li>Or type this code:</li></ol>" +
    '<div class="pl-code">' + esc(p.code.slice(0, 4) + " " + p.code.slice(4)) + "</div>" +
    '<div class="muted small" id="plExp"></div><div id="plPairSt" class="pl-pair-st">' + loading("Waiting for the phone…") + "</div></div></div>");
  try {
    await loadQr();
    const qr = window.qrcode(0, "M"); qr.addData(D.qrPayload(p.code)); qr.make();
    sh.el.querySelector("#plQr").innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  } catch (e) { sh.el.querySelector("#plQr").innerHTML = '<div class="muted small">QR unavailable — use the code.</div>'; }
  const t = setInterval(() => {
    const left = p.expiresAtMs - Date.now(), el = sh.el.querySelector("#plExp");
    if (!el) { clearInterval(t); return; }
    el.textContent = left > 0 ? "Expires in " + Math.floor(left / 60000) + ":" + String(Math.floor(left / 1000) % 60).padStart(2, "0") : "Expired — close and create a new code.";
  }, 1000);
  const stop = D.watchChildDoc(p.cid, (c) => {
    const st = sh.el.querySelector("#plPairSt"); if (!st) { stop(); return; }
    if (c && c.childUid) {
      st.innerHTML = '<span class="badge ok">' + icon("check", 12) + " Connected</span> " + esc(c.model || "");
      clearInterval(t); stop();
      selectChild(p.cid);
      setTimeout(() => sh.close(), 1600);
    }
  }, () => {});
}

function logoSvg(sz) {
  return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 108 108"><defs><linearGradient id="plg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3B82F6"/><stop offset="1" stop-color="#1D3FBF"/></linearGradient></defs>' +
    '<rect width="108" height="108" rx="30" fill="url(#plg)"/><path d="M54 25 77 33v19c0 15.5-9.5 27.5-23 32-13.5-4.5-23-16.5-23-32V33z" fill="none" stroke="#fff" stroke-width="4.2" stroke-linejoin="round"/>' +
    '<circle cx="48" cy="46" r="7" fill="#fff"/><path d="M36.5 69c0-8.5 5-13 11.5-13s11.5 4.5 11.5 13z" fill="#fff"/>' +
    '<circle cx="62" cy="55.5" r="5" fill="#fff" stroke="#2A5BE0" stroke-width="2.2"/><path d="M53.5 72c0-6 3.5-9 8.5-9s8.5 3 8.5 9z" fill="#fff" stroke="#2A5BE0" stroke-width="2.2"/></svg>';
}

export function unmount() {
  if (!S) return;
  Object.values(S.unsub).forEach((u) => { try { u(); } catch (e) {} });
  Object.values(S.sub).forEach((m) => m && m.reset && m.reset());
  Loc.destroy();
  S = null;
}

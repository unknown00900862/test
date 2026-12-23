// Parent Link: Location monitoring — current/last location on an interactive map, update
// time, permission/sharing status, history (where consent and permissions allow).
import { $, esc, loading, toast, timeAgo, fmtDateTime, loadLeaflet } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

let M = null; // { map, marker, circle, line, cid, range, points }
const RANGES = [["day", "24 hours", 86400000], ["week", "7 days", 7 * 86400000], ["month", "30 days", 30 * 86400000]];

export function render(ctx) {
  const { body, child, cid, rules } = ctx;
  if (!child) { body.innerHTML = loading(); return; }
  if (!body.querySelector("#plMap") || !M || M.cid !== cid) build(ctx);
  paintStatus(ctx);
  paintMarker(child);
}

function build(ctx) {
  destroy();
  const { body, cid, rules } = ctx;
  body.innerHTML =
    '<div class="grid2"><div class="card"><h3>Location sharing</h3><div class="health" id="plLocSt"></div>' +
    '<div class="pl-actions"><button class="small primary" data-l="locate">' + icon("locate", 14) + " Locate now</button>" +
    '<select id="plLocInt">' + [0, 5, 10, 15, 30, 60].map((m) => '<option value="' + m + '"' + (m === rules.locationIntervalMinutes ? " selected" : "") + ">" +
      (m ? "Update every " + m + " min" : "Location sharing off") + "</option>").join("") + "</select></div>" +
    '<p class="muted small">Android doesn\'t let apps turn location on by themselves. If it\'s off, the phone shows your child how to turn it back on' +
    (ctx.child && ctx.child.deviceOwner ? ", and on this Device Owner–managed phone you can lock it on under Device & permissions." : ".") + "</p></div>" +
    '<div class="card"><h3>History</h3><div class="chips" id="plLocR">' + RANGES.map(([k, l]) => '<span class="chip' + (k === "day" ? " on" : "") + '" data-r="' + k + '">' + esc(l) + "</span>").join("") +
    '</div><div id="plLocList" class="pl-loclist">' + loading() + "</div></div></div>" +
    '<div class="card" style="margin-top:14px;padding:0;overflow:hidden"><div id="plMap" class="pl-map"></div></div>';
  M = { cid, range: "day", points: [] };
  body.onclick = async (e) => {
    const b = e.target.closest("[data-l]");
    if (b) { await D.sendAction(cid, D.A.LOCATE_NOW); toast("Locate request sent"); return; }
    const r = e.target.closest("[data-r]");
    if (r) { M.range = r.dataset.r; body.querySelectorAll("#plLocR .chip").forEach((c) => c.classList.toggle("on", c === r)); loadHistory(); return; }
    const p = e.target.closest("[data-pt]");
    if (p && M.map) { const pt = M.points[Number(p.dataset.pt)]; if (pt) M.map.setView([pt.lat, pt.lng], 16); }
  };
  $("#plLocInt", body).onchange = async (e) => {
    const m = Number(e.target.value);
    await D.setRule(cid, ["locationIntervalMinutes"], m, { change: m ? "Location every " + m + " min" : "Location sharing off" });
    toast(m ? "Location updates every " + m + " min" : "Location sharing turned off");
  };
  loadLeaflet().then(() => {
    if (!M || M.cid !== cid) return;
    const el = document.getElementById("plMap"); if (!el) return;
    M.map = window.L.map(el, { zoomControl: true, attributionControl: true }).setView([20, 0], 2);
    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(M.map);
    paintMarker(ctx.child, true);
    loadHistory();
  }).catch((e) => { const el = document.getElementById("plMap"); if (el) el.innerHTML = '<div class="empty">' + esc(e.message) + "</div>"; });
}

function paintStatus(ctx) {
  const c = ctx.child, box = document.getElementById("plLocSt"); if (!box) return;
  const [l, cls] = D.LOC_STATUS[c.locationStatus] || ["Unknown", ""];
  const s = c.settings || {};
  box.innerHTML =
    row("Status", '<span class="badge ' + cls + '">' + esc(l) + "</span>") +
    row("Location permission", esc({ granted: "Allowed all the time", foreground_only: "Only while the app is open", denied: "Not allowed" }[s.location] || "—")) +
    row("Location services", s.locationServices === true ? '<span class="badge ok">On</span>' : s.locationServices === false ? '<span class="badge bad">Off</span>' : "—") +
    row("Last location", c.lastLocAtMs ? esc(fmtDateTime(c.lastLocAtMs)) + " (" + esc(timeAgo(c.lastLocAtMs)) + ")" : "none yet") +
    row("Accuracy", c.lastLocAccuracyM ? "±" + Math.round(c.lastLocAccuracyM) + " m" : "—") +
    (c.locationLocked ? row("Location lock", '<span class="badge ok">Locked on (Device Owner)</span>') : "");
}
const row = (k, v) => "<div><span>" + esc(k) + '</span><span class="muted small">' + v + "</span></div>";

function paintMarker(c, fit) {
  if (!M || !M.map || !c || !c.lastLocAtMs) return;
  const ll = [c.lastLat, c.lastLng], L = window.L;
  if (!M.marker) {
    M.marker = L.circleMarker(ll, { radius: 9, color: "#fff", weight: 3, fillColor: "#2A5BE0", fillOpacity: 1 }).addTo(M.map);
    M.circle = L.circle(ll, { radius: c.lastLocAccuracyM || 30, color: "#2A5BE0", weight: 1, fillOpacity: 0.12 }).addTo(M.map);
    fit = true;
  } else { M.marker.setLatLng(ll); M.circle.setLatLng(ll).setRadius(c.lastLocAccuracyM || 30); }
  M.marker.bindTooltip((c.displayName || "Child") + " · " + timeAgo(c.lastLocAtMs));
  if (fit) M.map.setView(ll, 15);
}

async function loadHistory() {
  if (!M) return;
  const list = document.getElementById("plLocList"); if (list) list.innerHTML = loading();
  const span = (RANGES.find((r) => r[0] === M.range) || RANGES[0])[2];
  const cid = M.cid;
  try {
    const pts = await D.locationsSince(cid, Date.now() - span);
    if (!M || M.cid !== cid) return;
    M.points = pts;
    if (M.line) { M.line.remove(); M.line = null; }
    if (M.map && pts.length > 1) M.line = window.L.polyline(pts.map((p) => [p.lat, p.lng]), { color: "#3B82F6", weight: 3, opacity: 0.6 }).addTo(M.map);
    if (list) list.innerHTML = pts.length ? pts.slice(0, 200).map((p, i) =>
      '<div class="row tap" data-pt="' + i + '"><span class="pl-req-ic">' + icon("pin", 15) + '</span><div class="grow"><div class="t1">' + esc(fmtDateTime(p.atEpochMs)) + "</div>" +
      '<div class="t2">' + p.lat.toFixed(5) + ", " + p.lng.toFixed(5) + " · ±" + Math.round(p.accuracyM || 0) + " m" + (p.batteryPct >= 0 ? " · " + p.batteryPct + "% battery" : "") + "</div></div></div>").join("")
      : '<div class="muted small" style="padding:6px">No locations in this period.</div>';
  } catch (e) { if (list) list.innerHTML = '<div class="muted small">' + esc(e.message) + "</div>"; }
}

export function destroy() { if (M && M.map) { try { M.map.remove(); } catch (e) {} } M = null; }
export function reset() { destroy(); }

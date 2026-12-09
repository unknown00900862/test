import { sub, getDocs, query, where, getCountFromServer } from "../fb.js";
import { $, esc, timeAgo, fmtDateTime, startOfDay, h, loadLeaflet } from "../util.js";
import { icon } from "../icons.js";

const TILES = [["screens", "image", "Screenshots today", "blue"], ["chats", "chat", "Messages today", "green"],
  ["calls", "phone", "Calls today", "amber"], ["calls", "trash", "Calls deleted on phone", "red"]];

let ctxRef = null, el = null, map = null, marker = null, ring = null;

/** Small live map of the current position (OpenStreetMap tiles - no database reads). */
async function paintMap(dv) {
  if (!el || dv.lastLat == null) return;
  const box = $("#ovMap", el);
  if (!box) return;
  box.classList.remove("hidden");
  try { await loadLeaflet(); } catch (e) { box.classList.add("hidden"); return; }
  if (!el) return;
  const ll = [dv.lastLat, dv.lastLng], acc = dv.lastAccuracy || 0;
  if (!map) {
    map = L.map(box, { zoomControl: false, attributionControl: false, dragging: !L.Browser.mobile, scrollWheelZoom: false }).setView(ll, 16);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(map);
    marker = L.circleMarker(ll, { radius: 8, color: "#fff", weight: 3, fillColor: "#3fb950", fillOpacity: 1 }).addTo(map);
    ring = L.circle(ll, { radius: acc, color: "#3fb950", weight: 1, fillOpacity: .12 }).addTo(map);
    box.onclick = () => ctxRef && ctxRef.go("location");
  } else { marker.setLatLng(ll); ring.setLatLng(ll).setRadius(acc); map.panTo(ll); }
}

async function countSince(dev, coll, since) {
  try { return (await getCountFromServer(query(sub(dev, coll), where("time", ">=", since)))).data().count; }
  catch (e) { return null; }
}
async function countDeletedCalls(dev) {
  try { return (await getCountFromServer(query(sub(dev, "callLogs"), where("deleted", "==", true)))).data().count; }
  catch (e) { return null; }
}
async function shotsToday(dev, sod) {
  try {
    const snap = await getDocs(query(sub(dev, "hours"), where("hourStart", ">=", sod)));
    return snap.docs.reduce((a, d) => a + Math.max(0, d.data().count || 0), 0);
  } catch (e) { return null; }
}

function tile([route, ic, label, tone], n) {
  return '<div class="tile" data-go="' + route + '"><div class="tic t-' + tone + '">' + icon(ic, 19) + '</div><div class="n">' +
    (n == null ? "—" : n.toLocaleString()) + '</div><div class="l">' + esc(label) + "</div></div>";
}

function statusRow(label, on, hint) {
  const b = on === true ? '<span class="badge ok">On</span>' : on === false ? '<span class="badge bad">Off</span>' : '<span class="badge">Unknown</span>';
  return '<div><span>' + esc(label) + (on === false && hint ? '<div class="muted small">' + esc(hint) + "</div>" : "") + "</span>" + b + "</div>";
}

function callRecRow(hl) {
  const on = hl.callRecorderOn === true, paired = hl.callRecorderPaired === true;
  const badge = on ? '<span class="badge ok">Recording</span>' : paired ? '<span class="badge warn">Paired · off</span>' : '<span class="badge bad">Not set up</span>';
  const hint = on ? "" : '<div class="muted small">Open Family Safety on the phone → "Set up call recorder"' + (paired ? " and turn it on" : "") + "</div>";
  return '<div><span>Call recording' + hint + "</span>" + badge + "</div>";
}

function paintDevice(dv) {
  if (!el) return;
  const ls = dv.lastSeen || 0, online = ls && Date.now() - ls < 5 * 60000;
  const hl = dv.health || {};
  const healthStale = hl.healthTime && Date.now() - hl.healthTime > 15 * 60000;
  $("#ovSeen", el).innerHTML = online ? '<span class="badge ok">Online</span> last seen ' + esc(timeAgo(ls))
    : ls ? '<span class="badge warn">Offline</span> last seen ' + esc(timeAgo(ls)) : '<span class="badge">Never seen</span>';
  $("#ovHealth", el).innerHTML =
    statusRow("Screenshots (accessibility)", hl.accessibilityOn, "Re-enable Family Safety in Accessibility settings on the phone") +
    statusRow("Notifications & app calls", hl.notifAccessOn, "Grant Notification access to Family Safety on the phone") +
    statusRow("Audio & video files", hl.filesAccessOn, "Grant All-files access on the phone") +
    callRecRow(hl) +
    '<div class="muted small">' + (hl.healthTime ? "Checked " + esc(timeAgo(hl.healthTime)) + (healthStale ? " — may be out of date" : "") : "No health report yet") + "</div>";
  const iv = dv.captureIntervalMs;
  $("#ovCapture", el).innerHTML =
    "<dt>Auto-capture</dt><dd>" + (iv === 0 ? '<span class="badge warn">Off</span>' : iv ? "Every " + Math.round(iv / 1000) + " s" : "Default (30 s)") + "</dd>" +
    "<dt>Capture on tap</dt><dd>" + (dv.captureOnClick === false ? "Off" : "On") + "</dd>";
  const loc = $("#ovLoc", el);
  if (dv.lastLat != null) {
    const acc = dv.lastAccuracy != null ? " (±" + Math.round(dv.lastAccuracy) + " m)" : "";
    const zones = (dv.insideZones || []).length ? "Inside: " + dv.insideZones.map(esc).join(", ") : "Outside all safe zones";
    loc.innerHTML = '<div style="font-size:16px;font-weight:600">' + dv.lastLat.toFixed(5) + ", " + dv.lastLng.toFixed(5) + esc(acc) + "</div>" +
      '<div class="muted small" style="margin-top:4px">' + esc(fmtDateTime(ls)) + " · " + zones + "</div>" +
      '<a class="chip" target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + dv.lastLat + "," + dv.lastLng + '">' + icon("external", 14) + ' Open in Google Maps</a> ' +
      '<span class="chip" data-go="location">' + icon("pin", 14) + ' History</span>';
    paintMap(dv);
  } else loc.innerHTML = '<span class="muted">No location yet.</span>';
}

export async function mount(view, ctx) {
  ctxRef = ctx;
  el = h('<div>' +
    '<div class="page-h"><h2>' + esc(ctx.devName) + '</h2><span id="ovSeen" class="muted"></span></div>' +
    '<div class="tiles" id="ovTiles">' + TILES.map((t) => tile(t, null)).join("") + "</div>" +
    '<div class="grid2">' +
    '<div class="card"><h3>Current location</h3><div id="ovMap" class="minimap hidden"></div><div id="ovLoc"></div></div>' +
    '<div class="card"><h3>Monitoring</h3><div class="health" id="ovHealth"></div><dl class="kv" id="ovCapture" style="margin-top:12px"></dl></div>' +
    "</div></div>");
  view.innerHTML = "";
  view.appendChild(el);
  el.addEventListener("click", (e) => { const t = e.target.closest("[data-go]"); if (t) ctx.go(t.dataset.go); });
  paintDevice(ctx.device || {});

  // Today's counts: cached for 2 minutes so switching tabs doesn't re-count.
  const key = "ov_counts", c = ctx.cache.get(key);
  let counts = c && Date.now() - c.at < 120000 ? c.v : null;
  if (!counts) {
    const sod = startOfDay(), dev = ctx.dev;
    const [s, n, cl, ac, del] = await Promise.all([
      shotsToday(dev, sod), countSince(dev, "notifications", sod), countSince(dev, "callLogs", sod),
      countSince(dev, "appCalls", sod), countDeletedCalls(dev)]);
    counts = [s, n, cl == null && ac == null ? null : (cl || 0) + (ac || 0), del];
    ctx.cache.set(key, { at: Date.now(), v: counts });
  }
  if (!el || ctxRef !== ctx) return;
  $("#ovTiles", el).innerHTML = TILES.map((t, i) => tile(t, counts[i])).join("");
}

export function onDevice(dv) { paintDevice(dv); }
export function unmount() { if (map) map.remove(); map = marker = ring = null; el = null; ctxRef = null; }

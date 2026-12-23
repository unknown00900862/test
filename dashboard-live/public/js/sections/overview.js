import { sub, getDocs, query, where, getCountFromServer } from "../fb.js";
import { countShotsRange } from "../shotstore.js";
import { $, esc, timeAgo, fmtDateTime, startOfDay, h, loadLeaflet, sheet, toast } from "../util.js";
import { sendCommand } from "../actions.js";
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
  try { if (coll === "screens") return await countShotsRange(dev, since, Date.now() + 86400000); return (await getCountFromServer(query(sub(dev, coll), where("time", ">=", since)))).data().count; }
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

// Microphone: permission (needed for call recording + Listen) + whether it's recording right now.
function micRow(dv) {
  const hl = dv.health || {};
  const recording = dv.micState === "recording" && dv.micStateAt && Date.now() - dv.micStateAt < 90000;
  let out = "";
  if (recording) {
    out += '<div><span>Microphone<div class="muted small">Live listening is on right now.</div></span><span class="badge warn">● Recording</span></div>';
  } else if (hl.micPerm === true) {
    out += '<div><span>Microphone' + (dv.callRecEnabled ? '<div class="muted small">Call recording is on.</div>' : "") + '</span><span class="badge ok">Allowed</span></div>';
  } else if (hl.micPerm === false) {
    out += '<div><span>Microphone<div class="muted small">Not allowed — open Family Safety on the phone and allow the Microphone. Call recording and Listen won’t work until then.</div></span><span class="badge bad">Not allowed</span></div>';
  } else {
    out += '<div><span>Microphone<div class="muted small">Update the phone to v1.45+ to report this.</div></span><span class="badge">Unknown</span></div>';
  }
  return out;
}

function batteryRows(hl) {
  let out = "";
  if (typeof hl.batteryPct === "number" && hl.batteryPct >= 0) {
    const low = hl.batteryPct <= 20 && !hl.charging;
    out += '<div><span>Battery</span><span class="badge ' + (low ? "warn" : "ok") + '">' + hl.batteryPct + "%" + (hl.charging ? " ⚡" : "") + "</span></div>";
  }
  if (hl.powerSaveOn) out += '<div><span>Battery Saver<div class="muted small">Low-power mode throttles background apps, so capture can pause. Turn Battery Saver OFF on the phone (or charge above ~20%).</div></span><span class="badge bad">On</span></div>';
  if (hl.batteryUnrestricted === false) out += '<div><span>Battery usage<div class="muted small">Set Family Safety to Unrestricted: phone Settings → Apps → Family Safety → Battery.</div></span><span class="badge bad">Restricted</span></div>';
  return out;
}

// Installed app build + OS, reported by the phone in its health doc (v1.39+). Older builds don't
// send it, so show a gentle "update to see" hint instead of a blank.
function versionRow(hl) {
  if (hl.appVersion) {
    const bits = [hl.deviceModel, hl.androidRelease ? "Android " + hl.androidRelease : ""].filter(Boolean);
    const sub = bits.length ? '<div class="muted small">' + esc(bits.join(" · ")) + "</div>" : "";
    return '<div><span>Installed app' + sub + '</span><span class="badge ok">v' + esc(hl.appVersion) +
      (hl.appVersionCode ? " (" + esc(hl.appVersionCode) + ")" : "") + "</span></div>";
  }
  return '<div><span>Installed app<div class="muted small">Update the phone to v1.39+ to report its version here</div></span><span class="badge">Unknown</span></div>';
}

function callRecRow(hl) {
  const on = hl.callRecorderOn === true, paired = hl.callRecorderPaired === true;
  const badge = on ? '<span class="badge ok">Recording</span>' : paired ? '<span class="badge warn">Paired · off</span>' : '<span class="badge bad">Not set up</span>';
  const hint = on ? "" : '<div class="muted small">Open Family Safety on the phone → "Set up call recorder"' + (paired ? " and turn it on" : "") + "</div>";
  return '<div><span>Call recording' + hint + "</span>" + badge + "</div>";
}

function paintDevice(dv) {
  if (!el) return;
  const st = $("#ovStore", el), cu = dv.cldUsage, ss = (dv.health || {}).shotStats;
  if (st && (cu || ss)) st.textContent = [cu ? "Cloudinary " + Math.round((cu.credits / (cu.limit || 25)) * 100) + "% of free credits" : "",
    ss ? (ss.uploaded || 0) + " screenshots today, " + Object.keys(ss).filter((k) => k.startsWith("skip_")).reduce((a, k) => a + ss[k], 0) + " junk skipped on the phone" : ""].filter(Boolean).join(" · ") + " — tap to check space and clean up";
  const ls = dv.lastSeen || 0, online = ls && Date.now() - ls < 12 * 60000;
  const hl = dv.health || {};
  const healthStale = hl.healthTime && Date.now() - hl.healthTime > 15 * 60000;
  $("#ovSeen", el).innerHTML = online ? '<span class="badge ok">Online</span> last seen ' + esc(timeAgo(ls))
    : ls ? '<span class="badge warn">Offline</span> last seen ' + esc(timeAgo(ls)) : '<span class="badge">Never seen</span>';
  $("#ovHealth", el).innerHTML =
    statusRow("Screenshots (accessibility)", hl.accessibilityOn, "Re-enable Family Safety in Accessibility settings on the phone") +
    statusRow("Notifications & app calls", hl.notifAccessOn, "Grant Notification access to Family Safety on the phone") +
    statusRow("Audio & video files", hl.filesAccessOn, "Grant All-files access on the phone") +
    micRow(dv) +
    batteryRows(hl) +
    versionRow(hl) +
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
    '<div class="card tap storage-card" data-go="storage"><div class="grow"><h3 style="margin:0">💾 Database space & cleanup</h3><div class="muted small" id="ovStore">How full the free database is, why uploads stop, and junk you can clear (blank / home / duplicate screens, telecom notices).</div></div>' + icon("right", 20) + "</div>" +
    '<div class="grid2">' +
    '<div class="card"><h3>Current location</h3><div id="ovMap" class="minimap hidden"></div><div id="ovLoc"></div></div>' +
    '<div class="card"><h3>Monitoring</h3><div class="health" id="ovHealth"></div><dl class="kv" id="ovCapture" style="margin-top:12px"></dl>' +
    '<button class="small primary" id="ovReactivate" style="margin-top:12px">' + icon("refresh", 15) + ' Reactivate monitoring</button></div>' +
    "</div></div>");
  view.innerHTML = "";
  view.appendChild(el);
  el.addEventListener("click", (e) => { const t = e.target.closest("[data-go]"); if (t) ctx.go(t.dataset.go); });
  $("#ovReactivate", el).onclick = reactivate;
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

// Nudge the phone to resume capture, and spell out the on-device steps (Android won't let the
// dashboard re-enable a stopped accessibility service remotely — that part must be done on the phone).
async function reactivate() {
  const btn = $("#ovReactivate", el); if (btn) { btn.disabled = true; btn.innerHTML = "Sending…"; }
  try { await sendCommand(ctxRef.dev, { type: "burst", count: 6, intervalMs: 4000 }); } catch (e) {}
  try { await sendCommand(ctxRef.dev, { type: "locate" }); } catch (e) {}
  if (btn) { btn.disabled = false; btn.innerHTML = icon("refresh", 15) + " Reactivate monitoring"; }
  toast("Wake signal sent to the phone");
  sheet("Reactivate monitoring",
    "<p>Sent a wake signal — if screen capture is still running, the phone will take a few screenshots now (check <b>Screenshots</b> in a minute).</p>" +
    '<p class="muted small">If nothing new shows up, monitoring was stopped on the phone, and Android only lets it be turned back on <b>there</b>:</p>' +
    '<ol style="margin:8px 0 0 18px;line-height:1.8;font-size:14px">' +
    "<li><b>Open the Family Safety app</b> on the phone — just opening it revives the background service.</li>" +
    "<li>Settings → <b>Accessibility → Family Safety</b> → turn it <b>Off, then On</b>.</li>" +
    "<li>Settings → Apps → Family Safety → <b>Battery → Unrestricted</b>.</li>" +
    '<li>If the rows above show "Off", grant <b>Notification access</b> and <b>All-files access</b> too.</li>' +
    "</ol>");
}

export function onDevice(dv) { paintDevice(dv); }
export function unmount() { if (map) map.remove(); map = marker = ring = null; el = null; ctxRef = null; }

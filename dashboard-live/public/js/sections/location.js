import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit, writeBatch, updateDoc } from "../fb.js";
import { $, esc, h, fmtTime, fmtDay, fmtDateTime, fmtMin, dayKey, timeAgo, loading, empty, errorBox, loadLeaflet, toast, confirmBox, sheet } from "../util.js";
import { sendCommand } from "../actions.js";
import { icon } from "../icons.js";

const DAYS = 7, STAY_RADIUS_M = 150, MIN_STAY_MS = 10 * 60000;
const LIVE_MS = 2 * 60000, RECENT_MS = 30 * 60000;   // < 2 min = live, < 30 min = recent, else stale
let S = null;

/** Map base layers. Satellite/Hybrid use Esri World Imagery — free, no API key (Google's needs a
 *  billed key). Hybrid = imagery + a place/road reference overlay. */
function makeBaseLayers() {
  const osm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" });
  const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" });
  const ref = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
    { maxZoom: 19, attribution: "Labels © Esri" });
  const hybrid = L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, attribution: "Imagery © Esri" }),
    ref,
  ]);
  return { Normal: osm, Satellite: sat, Hybrid: hybrid };
}
const liveState = (dv) => { const a = Date.now() - (dv.lastSeen || 0); return a < LIVE_MS ? "live" : a < RECENT_MS ? "recent" : "stale"; };
const liveColor = (st) => st === "live" ? "#3fb950" : st === "recent" ? "#d29922" : "#8b949e";

function distM(a, b) {
  const R = 6371000, r = (d) => d * Math.PI / 180, dLat = r(b[0] - a[0]), dLng = r(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
/** Cluster consecutive points into "stays" (same place for 10+ minutes). */
function buildStays(points) {
  const out = []; let c = null;
  const flush = () => { if (c && c.end - c.start >= MIN_STAY_MS) out.push({ lat: c.la / c.n, lng: c.ln / c.n, start: c.start, end: c.end }); };
  for (const p of points) {
    if (c && distM([c.la / c.n, c.ln / c.n], [p.lat, p.lng]) <= STAY_RADIUS_M) { c.la += p.lat; c.ln += p.lng; c.n++; c.end = p.time; }
    else { flush(); c = { la: p.lat, ln: p.lng, n: 1, start: p.time, end: p.time }; }
  }
  flush();
  return out;
}

/** Last 7 days of points, cached in this browser; only points newer than the cache are fetched. */
async function loadPoints(ctx) {
  let resetAt = ctx.device && ctx.device.lastSeen ? (ctx.device.locResetAt || 0) : null;
  if (resetAt == null) { try { resetAt = ((await getDoc(doc(db, "devices", ctx.dev))).data() || {}).locResetAt || 0; } catch (e) { resetAt = 0; } }
  const key = "fsl_loc_" + ctx.dev, cutoff = Date.now() - DAYS * 86400000;
  let pts = [];
  try { const c = JSON.parse(localStorage.getItem(key) || "null"); if (c && c.resetAt === resetAt && Array.isArray(c.pts)) pts = c.pts; } catch (e) {}
  pts = pts.filter((p) => p[0] >= cutoff);
  const newest = pts.length ? pts[pts.length - 1][0] : cutoff - 1;
  try {
    const snap = await getDocs(query(sub(ctx.dev, "locations"), where("time", ">", newest), orderBy("time", "desc"), limit(6000)));
    const fresh = [];
    snap.forEach((d) => { const x = d.data(); if (x.lat != null && x.time) fresh.push([x.time, x.lat, x.lng]); });
    pts = pts.concat(fresh.reverse());
    try { localStorage.setItem(key, JSON.stringify({ resetAt, pts })); } catch (e) {}
  } catch (e) { if (!pts.length) throw e; }
  return pts.map((p) => ({ time: p[0], lat: p[1], lng: p[2] }));
}

export async function mount(view, ctx) {
  S = { ctx, day: dayKey(Date.now()), el: null, map: null, layer: null, cur: null };
  S.el = h('<div><div class="page-h"><h2>Location</h2><span class="muted" id="loNow"></span>' +
    '<span style="flex:1"></span>' +
    '<button class="small primary" id="loRefresh" title="Ask the phone for a fresh location">' + icon("locate", 15) + " Refresh</button>" +
    '<button class="small ghost" id="loCenter" title="Centre on the device">' + icon("locate", 16) + "</button>" +
    '<button class="iconbtn" id="loDel" title="Delete location history" aria-label="Delete location history">' + icon("trash", 18) + "</button></div>" +
    '<div class="chips" id="loDays" style="margin-bottom:12px"></div>' +
    '<div class="map" id="loMap"></div>' +
    '<div class="grid2" style="margin-top:14px"><div class="card"><h3>Places this day</h3><div id="loStays">' + loading() + '</div></div>' +
    '<div class="card"><h3>Safe-zone alerts</h3><div id="loZones">' + loading() + "</div></div></div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  S.el.addEventListener("click", onSectionClick);
  paintNow(ctx.device || {});
  const mine = S;
  try { await loadLeaflet(); } catch (e) { $("#loMap", S.el).innerHTML = errorBox(e); }
  if (S !== mine) return;
  if (window.L) {
    S.map = L.map($("#loMap", S.el), { zoomControl: true }).setView([20.6, 78.9], 4);
    const bases = makeBaseLayers();
    const saved = localStorage.getItem("fsl_maptype");
    (bases[saved] || bases.Normal).addTo(S.map);
    L.control.layers(bases, null, { position: "topright" }).addTo(S.map);
    S.map.on("baselayerchange", (e) => { try { localStorage.setItem("fsl_maptype", e.name); } catch (x) {} });
    S.layer = L.layerGroup().addTo(S.map);
    updateLive(ctx.device || {});
  }
  loadZones();
  let pts = ctx.cache.get("loc");
  if (!pts) {
    try { pts = await loadPoints(ctx); } catch (e) { if (S === mine) $("#loStays", S.el).innerHTML = errorBox(e); return; }
    ctx.cache.set("loc", pts);
  }
  if (S !== mine) return;
  S.pts = pts;
  paintDays();
  drawDay();
}

// ---------- current-location sharing ----------
const mapsUrl = (lat, lng) => "https://www.google.com/maps?q=" + lat + "," + lng;

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast("Location link copied"); return; }
  catch (e) {}
  try {
    const ta = document.createElement("textarea");
    ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    toast("Location link copied");
  } catch (e) { toast("Couldn't copy"); }
}

function shareLoc() {
  if (!S.cur) { toast("No current location yet"); return; }
  const url = mapsUrl(S.cur.lat, S.cur.lng);
  if (navigator.share) navigator.share({ title: "Location", text: "Location", url }).catch(() => {});
  else window.open("https://wa.me/?text=" + encodeURIComponent("Location: " + url), "_blank", "noopener");
}

function waLoc() {
  if (!S.cur) { toast("No current location yet"); return; }
  window.open("https://wa.me/?text=" + encodeURIComponent("Location: " + mapsUrl(S.cur.lat, S.cur.lng)), "_blank", "noopener");
}

function onSectionClick(e) {
  if (e.target.closest("#loDel")) { openDeleteMenu(); return; }
  if (e.target.closest("#loRefresh")) { refreshLocation(); return; }
  if (e.target.closest("#loCenter")) { centerLive(); return; }
  const lb = e.target.closest("[data-loc]"); if (!lb) return;
  const act = lb.dataset.loc;
  if (!S.cur) { toast("No current location yet"); return; }
  if (act === "copy") copyText(mapsUrl(S.cur.lat.toFixed(6), S.cur.lng.toFixed(6)));
  else if (act === "dist") openDistance();
  else if (act === "wa") waLoc();
  else if (act === "share") shareLoc();
}

// ---------- distance & ETA (how far / how long to reach the device) ----------
const fmtDist = (m) => m < 1000 ? Math.round(m) + " m" : (m / 1000).toFixed(m < 10000 ? 1 : 0) + " km";

function myPos() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) { rej(new Error("no geolocation")); return; }
    navigator.geolocation.getCurrentPosition((p) => res(p.coords), (e) => rej(e), { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  });
}

async function openDistance() {
  if (!S.cur) { toast("No current location yet"); return; }
  const dest = S.cur;
  const dirUrl = "https://www.google.com/maps/dir/?api=1&destination=" + dest.lat + "," + dest.lng + "&travelmode=driving";
  const sh = sheet("Distance & time to reach",
    '<div id="distBody">' + loading("Finding your location…") + "</div>" +
    '<div class="sheet-btns" style="margin-top:12px"><button class="primary" data-dir="1">Directions in Google Maps</button></div>');
  sh.el.querySelector("[data-dir]").onclick = () => window.open(dirUrl, "_blank", "noopener");
  const body = sh.el.querySelector("#distBody");

  let me;
  try { me = await myPos(); }
  catch (e) {
    body.innerHTML = '<p class="muted small">Couldn’t get your location — allow location access in the browser, or just tap <b>Directions in Google Maps</b> below. Maps will use your location to show the exact distance and drive time.</p>';
    return;
  }
  const straight = distM([me.latitude, me.longitude], [dest.lat, dest.lng]);
  body.innerHTML =
    '<div class="row"><span class="call-ic">📏</span><div class="grow"><div class="t1">' + fmtDist(straight) + ' away</div><div class="t2">straight-line distance</div></div></div>' +
    '<div class="row"><span class="call-ic">🚗</span><div class="grow" id="distRoad"><div class="t1 muted">Calculating driving route…</div></div></div>';
  try {
    const r = await fetch("https://router.project-osrm.org/route/v1/driving/" + me.longitude + "," + me.latitude + ";" + dest.lng + "," + dest.lat + "?overview=false");
    const j = await r.json();
    const rt = j && j.routes && j.routes[0];
    const roadEl = sh.el.querySelector("#distRoad");
    if (!roadEl) return;
    if (rt) roadEl.innerHTML = '<div class="t1">' + fmtDist(rt.distance) + " by road</div><div class=\"t2\">about " + esc(fmtMin(Math.round(rt.duration / 60))) + " to reach by car</div>";
    else roadEl.innerHTML = '<div class="t1 muted">Driving route unavailable</div><div class="t2">use Directions below for drive time</div>';
  } catch (e) {
    const roadEl = sh.el.querySelector("#distRoad");
    if (roadEl) roadEl.innerHTML = '<div class="t1 muted">Driving route unavailable</div><div class="t2">use Directions below for drive time</div>';
  }
}

function paintNow(dv) {
  if (!S) return;
  const el = $("#loNow", S.el);
  if (dv.lastLat == null) { S.cur = null; el.innerHTML = ""; return; }
  S.cur = { lat: dv.lastLat, lng: dv.lastLng };
  const st = liveState(dv), pill = '<span class="live-pill ' + st + '">' + (st === "live" ? "● LIVE" : st === "recent" ? "● Recent" : "○ Stale") + "</span>";
  el.innerHTML = pill + " " + dv.lastLat.toFixed(5) + ", " + dv.lastLng.toFixed(5) +
    (dv.lastAccuracy ? " · ±" + Math.round(dv.lastAccuracy) + " m" : "") + " · " + esc(timeAgo(dv.lastSeen)) +
    ' · <a target="_blank" rel="noopener" href="' + mapsUrl(dv.lastLat, dv.lastLng) + '">Open map</a>' +
    ' <span class="loc-share">' +
      '<button class="chip" data-loc="copy" title="Copy a map link to this location">' + icon("copy", 14) + " Copy</button>" +
      '<button class="chip" data-loc="dist" title="Distance and time to reach this location">' + icon("locate", 14) + " Distance</button>" +
      '<button class="chip" data-loc="wa" title="Send this location on WhatsApp">🟢 WhatsApp</button>' +
      '<button class="chip" data-loc="share" title="Share this location">' + icon("external", 14) + " Share</button>" +
    "</span>";
}

// ---------- delete history ----------
function openDeleteMenu() {
  const dayLabel = fmtDay(new Date(S.day + "T12:00:00").getTime());
  const sh = sheet("Delete location history",
    '<p class="muted small">Permanently removes stored location points from the server to free up space. New points keep arriving while monitoring is on.</p>' +
    '<div class="sheet-btns" style="flex-direction:column;align-items:stretch;gap:8px">' +
      '<button class="ghost" data-del="day">Delete ' + esc(dayLabel) + "’s points</button>" +
      '<button class="danger" data-del="all">Delete ALL location history</button>' +
    "</div>");
  sh.el.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del]"); if (!b) return;
    const all = b.dataset.del === "all";
    sh.close();
    const ok = await confirmBox({
      title: all ? "Delete all location history?" : "Delete " + dayLabel + "’s points?",
      message: all
        ? "Every stored location point for this device will be permanently deleted. This can’t be undone."
        : "All location points on " + dayLabel + " will be permanently deleted. This can’t be undone.",
      okText: "Delete", danger: true,
    });
    if (ok) runDelete(all ? null : S.day);
  });
}

async function runDelete(dayK) {
  let from = 0, to = 0;
  if (dayK) { from = new Date(dayK + "T00:00:00").getTime(); to = from + 86400000; }
  const dev = S.ctx.dev;
  toast("Deleting…");
  let total = 0;
  try {
    while (true) {
      const qq = dayK
        ? query(sub(dev, "locations"), where("time", ">=", from), where("time", "<", to), orderBy("time"), limit(400))
        : query(sub(dev, "locations"), limit(400));
      const snap = await getDocs(qq);
      if (snap.empty) break;
      const batch = writeBatch(db);
      snap.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      total += snap.size;
      if (snap.size < 400) break;
    }
    if (!dayK) { try { await updateDoc(doc(db, "devices", dev), { locResetAt: Date.now() }); } catch (e) {} }
  } catch (e) { toast("Delete failed: " + ((e && e.message) || e)); return; }

  if (S && S.ctx.dev === dev) {
    S.pts = dayK ? (S.pts || []).filter((p) => dayKey(p.time) !== dayK) : [];
    S.ctx.cache.set("loc", S.pts);
    try {
      const skey = "fsl_loc_" + dev;
      if (S.pts.length) {
        let resetAt = 0; try { resetAt = (JSON.parse(localStorage.getItem(skey) || "null") || {}).resetAt || 0; } catch (_) {}
        localStorage.setItem(skey, JSON.stringify({ resetAt, pts: S.pts.map((p) => [p.time, p.lat, p.lng]) }));
      } else localStorage.removeItem(skey);
    } catch (_) {}
    paintDays();
    drawDay();
  }
  toast(total ? "Deleted " + total + " point" + (total > 1 ? "s" : "") : "Nothing to delete");
}

function paintDays() {
  const days = [...Array(DAYS)].map((_, i) => dayKey(Date.now() - i * 86400000));
  const counts = {}; (S.pts || []).forEach((p) => { const k = dayKey(p.time); counts[k] = (counts[k] || 0) + 1; });
  const dbox = $("#loDays", S.el);
  dbox.innerHTML = days.map((k) => '<span class="chip' + (k === S.day ? " on" : "") + '" data-k="' + k + '">' +
    esc(fmtDay(new Date(k + "T12:00:00").getTime())) + (counts[k] ? ' <span class="n">' + counts[k] + "</span>" : "") + "</span>").join("");
  dbox.onclick = (e) => { const c = e.target.closest("[data-k]"); if (!c) return; S.day = c.dataset.k; dbox.querySelectorAll("[data-k]").forEach((x) => x.classList.toggle("on", x === c)); drawDay(); };
}

function drawDay() {
  const pts = S.pts.filter((p) => dayKey(p.time) === S.day);
  const stays = buildStays(pts).reverse();
  const sbox = $("#loStays", S.el);
  sbox.innerHTML = stays.length ? stays.map((s) => '<div class="row stay"><span class="call-ic">📍</span><div class="grow"><div class="t1">' +
    esc(fmtTime(s.start) + " – " + fmtTime(s.end)) + '</div><div class="t2">' + s.lat.toFixed(5) + ", " + s.lng.toFixed(5) + "</div></div>" +
    '<a class="r" target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + s.lat + "," + s.lng + '">Map ›</a></div>').join("")
    : (pts.length ? '<div class="muted">Moving — no stops of 10+ minutes.</div>' : empty("📍", "No location points this day."));
  if (!S.map) return;
  S.layer.clearLayers();
  const dv = S.ctx.device || {};
  if (pts.length > 1) {
    const line = L.polyline(pts.map((p) => [p.lat, p.lng]), { color: "#4a9eff", weight: 3, opacity: .7 }).addTo(S.layer);
    stays.forEach((s) => L.circleMarker([s.lat, s.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#2f81f7", fillOpacity: 1 })
      .bindTooltip(fmtTime(s.start) + " – " + fmtTime(s.end)).addTo(S.layer));
    S.map.fitBounds(line.getBounds(), { padding: [30, 30] });
  }
  if (dv.lastLat != null && S.day === dayKey(Date.now()) && pts.length <= 1) S.map.setView([dv.lastLat, dv.lastLng], 15);
  (S.zones || []).forEach((z) => L.circle([z.lat, z.lng], { radius: z.radius || 150, color: "#3fb950", weight: 1, fillOpacity: .08 }).bindTooltip(z.name || "Zone").addTo(S.layer));
  updateLive(dv);   // the live marker lives on the map (not the per-day layer) so it always shows
  setTimeout(() => S && S.map && S.map.invalidateSize(), 100);
}

// ---------- live marker (current position, animated between real GPS points) ----------
function animateMarker(marker, to, ms = 800) {
  const from = marker.getLatLng(), t0 = performance.now();
  if (Math.abs(from.lat - to[0]) < 1e-7 && Math.abs(from.lng - to[1]) < 1e-7) return;
  (function step(t) {
    const k = Math.min(1, (t - t0) / ms);
    marker.setLatLng([from.lat + (to[0] - from.lat) * k, from.lng + (to[1] - from.lng) * k]);
    if (k < 1 && S && S.map) requestAnimationFrame(step);
  })(performance.now());
}
/** Create/move the persistent "current location" marker + accuracy circle, coloured by freshness. */
function updateLive(dv) {
  if (!S || !S.map || !dv || dv.lastLat == null) return;
  const to = [dv.lastLat, dv.lastLng], st = liveState(dv), color = liveColor(st);
  const tip = (st === "live" ? "Live now" : "Last seen " + timeAgo(dv.lastSeen)) + (dv.lastAccuracy ? " · ±" + Math.round(dv.lastAccuracy) + " m" : "");
  if (!S.liveMarker) {
    S.accCircle = L.circle(to, { radius: dv.lastAccuracy || 0, color, weight: 1, fillColor: color, fillOpacity: .08 }).addTo(S.map);
    S.liveMarker = L.circleMarker(to, { radius: 9, color: "#fff", weight: 3, fillColor: color, fillOpacity: 1 }).addTo(S.map);
  } else {
    animateMarker(S.liveMarker, to);
    S.accCircle.setLatLng(to).setRadius(dv.lastAccuracy || 0).setStyle({ color, fillColor: color });
    S.liveMarker.setStyle({ fillColor: color });
  }
  S.liveMarker.bindTooltip(tip);
}
function centerLive() {
  const dv = S.ctx.device || {};
  if (dv.lastLat == null) { toast("No location yet"); return; }
  S.map && S.map.setView([dv.lastLat, dv.lastLng], 16, { animate: true });
}
async function refreshLocation() {
  const btn = $("#loRefresh", S.el); if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Asking…'; }
  try { await sendCommand(S.ctx.dev, { type: "locate" }); toast("Asked the phone for a fresh location — it updates here in a few seconds."); }
  catch (e) { toast("Couldn't reach the phone: " + e.message); }
  setTimeout(() => { const b = $("#loRefresh", S.el); if (b) { b.disabled = false; b.innerHTML = icon("locate", 15) + " Refresh"; } }, 6000);
}

async function loadZones() {
  const mine = S;
  try {
    const [zs, ev] = await Promise.all([
      getDocs(sub(S.ctx.dev, "geofences")),
      getDocs(query(sub(S.ctx.dev, "geofenceEvents"), orderBy("time", "desc"), limit(20)))]);
    if (S !== mine) return;
    S.zones = zs.docs.map((d) => d.data()).filter((z) => z.lat != null);
    const rows = ev.docs.map((d) => d.data());
    $("#loZones", S.el).innerHTML = rows.length ? rows.map((e) => '<div class="row"><span class="call-ic">' + (e.type === "exit" || e.event === "exit" ? "🚪" : "🏠") + "</span>" +
      '<div class="grow"><div class="t1">' + esc((e.type || e.event || "") === "exit" ? "Left " : "Arrived at ") + esc(e.zone || "zone") + '</div><div class="t2">' + esc(fmtDateTime(e.time || 0)) + "</div></div></div>").join("")
      : '<div class="muted">' + (S.zones.length ? "No zone alerts yet." : "No safe zones set up (add them in the old dashboard).") + "</div>";
    if (S.pts) drawDay();
  } catch (e) { if (S === mine) $("#loZones", S.el).innerHTML = errorBox(e); }
}

export function onDevice(dv) { paintNow(dv); updateLive(dv); }
export function unmount() { if (S && S.map) S.map.remove(); S = null; }

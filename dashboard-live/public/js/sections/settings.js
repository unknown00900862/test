import { db, sub, doc, getDocs, setDoc } from "../fb.js";
import { $, esc, h, timeAgo, toast, promptBox, confirmBox, loadLeaflet, errorBox } from "../util.js";
import { sendCommand, setDeviceFields, binAndDelete } from "../actions.js";
import { icon } from "../icons.js";

let S = null;
const INTERVALS = [[0, "Off"], [10000, "Every 10 seconds"], [20000, "Every 20 seconds"], [30000, "Every 30 seconds"], [60000, "Every minute"], [300000, "Every 5 minutes"]];

export async function mount(view, ctx) {
  S = { ctx, el: null, map: null, zones: [], layer: null, pending: null };
  const dv = ctx.device || {};
  S.el = h('<div><div class="page-h"><h2>Settings</h2><span class="muted small">' + esc(ctx.devName) + "</span></div>" +
    '<div class="grid2">' +
    '<div class="card"><h3>Device</h3><dl class="kv"><dt>Name</dt><dd><span id="stName">' + esc(ctx.devName) + '</span> <button class="small ghost" id="stRename">' + icon("edit", 14) + ' Rename</button></dd>' +
    "<dt>Last seen</dt><dd>" + esc(timeAgo(dv.lastSeen)) + "</dd></dl>" +
    '<h3 style="margin-top:18px">Ask the phone now</h3><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button id="stCapture">📸 Capture now</button><button id="stLocate">📍 Locate now</button></div>' +
    '<p class="muted small">Capture now takes 12 screenshots, one every 5 seconds. Locate now asks for a fresh GPS fix.</p></div>' +
    '<div class="card"><h3>Screenshots</h3><label class="muted small">Auto-capture</label><select id="stInterval" style="width:100%;margin:4px 0 12px">' +
    INTERVALS.map(([v, l]) => '<option value="' + v + '">' + l + "</option>").join("") + "</select>" +
    '<label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="stTap" style="width:auto"> Capture on every tap</label>' +
    '<p class="muted small">Faster capture = more screenshots = more storage. 30 seconds is a good balance.</p></div>' +
    '<div class="card"><h3>Audio &amp; video capture</h3>' +
    '<label style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><input type="checkbox" id="stMedia" style="width:auto"> Save voice notes &amp; audio (WhatsApp, Telegram, chosen folders)</label>' +
    '<label style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><input type="checkbox" id="stVideo" style="width:auto"> Also save videos</label>' +
    '<label class="muted small" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">Largest video to upload <select id="stVMax">' +
    [2, 5, 8, 16, 25, 40].map((n) => '<option value="' + n + '">' + n + " MB</option>").join("") + "</select></label>" +
    '<label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="stDelAfter" style="width:auto"> Delete the original from the phone after a confirmed upload</label>' +
    '<p class="muted small">Files up to 40 MB stream fast from the cloud; larger clips are skipped. Video still uses free storage — keep the limit modest.</p></div></div>' +
    '<div class="card"><h3>Safe zones</h3><p class="muted small" style="margin-top:-4px">You get an alert when the phone enters or leaves a zone. To add one, type a name and radius, then tap the place on the map.</p>' +
    '<div class="toolbar"><input id="stZoneName" placeholder="Zone name (e.g. Home, School)"><select id="stZoneR"><option value="100">100 m</option><option value="150" selected>150 m</option><option value="300">300 m</option><option value="500">500 m</option><option value="1000">1 km</option></select></div>' +
    '<div class="map" id="stMap" style="height:320px"></div><div id="stZones" style="margin-top:10px"></div></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  const sel = $("#stInterval", S.el);
  sel.value = String(dv.captureIntervalMs != null ? dv.captureIntervalMs : 30000);
  if (![...sel.options].some((o) => o.selected)) sel.value = "30000";
  $("#stTap", S.el).checked = dv.captureOnClick !== false;

  sel.onchange = async () => { try { await setDeviceFields(ctx.dev, { captureIntervalMs: +sel.value }); toast("Auto-capture: " + sel.selectedOptions[0].text); } catch (e) { toast(e.message); } };
  $("#stTap", S.el).onchange = async (e) => { try { await setDeviceFields(ctx.dev, { captureOnClick: e.target.checked }); toast("Capture on tap " + (e.target.checked ? "on" : "off")); } catch (err) { toast(err.message); } };
  $("#stRename", S.el).onclick = async () => {
    const v = await promptBox({ title: "Rename device", value: ctx.devName });
    if (!v) return;
    try { await setDeviceFields(ctx.dev, { displayName: v }); $("#stName", S.el).textContent = v; const o = document.querySelector('#device option[value="' + ctx.dev + '"]'); if (o) o.textContent = v; toast("Renamed"); }
    catch (e) { toast(e.message); }
  };
  $("#stMedia", S.el).checked = dv.mediaCaptureEnabled !== false;
  $("#stVideo", S.el).checked = dv.mediaIncludeVideo !== false;
  $("#stVMax", S.el).value = String(dv.mediaVideoMaxMB || 8);
  $("#stDelAfter", S.el).checked = !!dv.mediaDeleteAfterUpload;
  const save = async (f, v, msg) => { try { await setDeviceFields(ctx.dev, { [f]: v }); toast(msg); } catch (e) { toast(e.message); } };
  $("#stMedia", S.el).onchange = (e) => save("mediaCaptureEnabled", e.target.checked, "Audio capture " + (e.target.checked ? "on" : "off"));
  $("#stVideo", S.el).onchange = (e) => save("mediaIncludeVideo", e.target.checked, "Video capture " + (e.target.checked ? "on" : "off"));
  $("#stVMax", S.el).onchange = (e) => save("mediaVideoMaxMB", +e.target.value, "Largest video: " + e.target.value + " MB");
  $("#stDelAfter", S.el).onchange = async (e) => {
    if (e.target.checked && !(await confirmBox({ title: "Delete originals after upload?", okText: "Turn on",
      message: "After a file is uploaded AND confirmed on the server, the app permanently deletes the original from the phone. This cannot be undone." }))) { e.target.checked = false; return; }
    save("mediaDeleteAfterUpload", e.target.checked, "Delete after upload " + (e.target.checked ? "on" : "off"));
  };
  $("#stCapture", S.el).onclick = (e) => command(e.target, { type: "burst", count: 12, intervalMs: 5000 }, "Capturing… new screenshots appear in a minute");
  $("#stLocate", S.el).onclick = (e) => command(e.target, { type: "locate" }, "Location requested — the map updates when the phone answers");
  await loadZones();
}

async function command(btn, cmd, msg) {
  btn.disabled = true;
  try { await sendCommand(S.ctx.dev, cmd); toast(msg); } catch (e) { toast("Couldn't reach the phone: " + e.message); }
  setTimeout(() => { btn.disabled = false; }, 8000);
}

async function loadZones() {
  const mine = S;
  try { const snap = await getDocs(sub(S.ctx.dev, "geofences")); S.zones = snap.docs.map((d) => ({ id: d.id, ...d.data() })); }
  catch (e) { $("#stZones", S.el).innerHTML = errorBox(e); return; }
  if (S !== mine) return;
  renderZones();
  try { await loadLeaflet(); } catch (e) { $("#stMap", S.el).innerHTML = errorBox(e); return; }
  if (S !== mine) return;
  const dv = S.ctx.device || {};
  const center = dv.lastLat != null ? [dv.lastLat, dv.lastLng] : S.zones[0] ? [S.zones[0].lat, S.zones[0].lng] : [20.6, 78.9];
  S.map = L.map($("#stMap", S.el)).setView(center, dv.lastLat != null || S.zones[0] ? 15 : 4);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(S.map);
  S.layer = L.layerGroup().addTo(S.map);
  if (dv.lastLat != null) L.circleMarker(center, { radius: 7, color: "#fff", weight: 2, fillColor: "#3fb950", fillOpacity: 1 }).bindTooltip("Phone now").addTo(S.map);
  drawZones();
  S.map.on("click", async (e) => {
    const name = ($("#stZoneName", S.el).value || "").trim();
    if (!name) { toast("Type a zone name first, then tap the map"); $("#stZoneName", S.el).focus(); return; }
    const radius = +$("#stZoneR", S.el).value || 150;
    const z = { name, lat: e.latlng.lat, lng: e.latlng.lng, radius, createdAt: Date.now() };
    try {
      const ref = doc(sub(S.ctx.dev, "geofences"));
      await setDoc(ref, z);
      S.zones.push({ id: ref.id, ...z }); $("#stZoneName", S.el).value = "";
      renderZones(); drawZones(); toast("Zone “" + name + "” added");
    } catch (err) { toast("Couldn't add zone: " + err.message); }
  });
}

function drawZones() {
  if (!S.map) return;
  S.layer.clearLayers();
  S.zones.forEach((z) => L.circle([z.lat, z.lng], { radius: z.radius || 150, color: "#3fb950", weight: 2, fillOpacity: .12 }).bindTooltip(z.name || "Zone", { permanent: true, direction: "center" }).addTo(S.layer));
}

function renderZones() {
  const box = $("#stZones", S.el);
  box.innerHTML = S.zones.length ? S.zones.map((z) => '<div class="row"><span class="call-ic">📍</span><div class="grow"><div class="t1">' + esc(z.name || "Zone") +
    '</div><div class="t2">' + (z.radius >= 1000 ? z.radius / 1000 + " km" : (z.radius || 150) + " m") + " radius</div></div>" +
    '<button class="small ghost" data-del="' + esc(z.id) + '">' + icon("trash", 15) + '</button></div>').join("") : '<div class="muted small">No safe zones yet.</div>';
  box.onclick = async (e) => {
    const b = e.target.closest("[data-del]"); if (!b) return;
    const z = S.zones.find((x) => x.id === b.dataset.del);
    if (!(await confirmBox({ title: "Delete zone “" + (z.name || "Zone") + "”?", message: "It goes to the recycle bin (7 days).", okText: "Delete" }))) return;
    try {
      await binAndDelete(S.ctx.dev, [{ coll: "geofences", id: z.id, data: z, kind: "geofence", label: z.name || "Zone", sub: (z.radius || 150) + " m radius" }]);
      S.zones = S.zones.filter((x) => x.id !== z.id); renderZones(); drawZones(); toast("Zone deleted");
    } catch (err) { toast(err.message); }
  };
}

export function unmount() { if (S && S.map) S.map.remove(); document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

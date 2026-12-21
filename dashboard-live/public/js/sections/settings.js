import { db, sub, doc, getDocs, setDoc } from "../fb.js";
import { $, esc, h, timeAgo, toast, promptBox, confirmBox, loadLeaflet, errorBox, busy } from "../util.js";
import { sendCommand, setDeviceFields, binAndDelete, deleteEntireDevice } from "../actions.js";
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
    '<label class="muted small" style="display:block;margin-top:12px">Daily limit per phone (automatic screenshots) — applies to <b>' + esc(ctx.devName) + '</b> only</label><select id="stCap" style="width:100%;margin:4px 0 6px">' +
    [[300, "300 a day"], [500, "500 a day"], [600, "600 a day (default)"], [800, "800 a day"], [1000, "1,000 a day"], [1500, "1,500 a day"], [2000, "2,000 a day"], [3000, "3,000 a day"], [5000, "5,000 a day"], [8000, "8,000 a day"], [10000, "10,000 a day"], [15000, "15,000 a day"], [20000, "20,000 a day (max)"]].map(([v, l]) => '<option value="' + v + '">' + l + "</option>").join("") + "</select>" +
    '<p class="muted small">This limit is <b>per device</b> — changing it here only affects ' + esc(ctx.devName) + ', not your other phones. Faster capture = more screenshots = more storage. After the daily limit the phone keeps one screenshot every 2 minutes. <b>Heads-up:</b> the free database allows ≈20,000 writes a day <b>shared by all phones together</b>, so if you set a high limit on more than one device they can run each other out of writes — raise it on one phone at a time. Duplicate, blank and home screens are never uploaded.</p></div>' +
    '<div class="card"><h3>Audio &amp; video capture</h3>' +
    '<label style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><input type="checkbox" id="stMedia" style="width:auto"> Save voice notes &amp; audio (WhatsApp, Telegram, chosen folders)</label>' +
    '<label style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><input type="checkbox" id="stVideo" style="width:auto"> Also save videos</label>' +
    '<label class="muted small" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">Largest video to upload <select id="stVMax">' +
    [2, 5, 8, 16, 25, 40].map((n) => '<option value="' + n + '">' + n + " MB</option>").join("") + "</select></label>" +
    '<label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="stDelAfter" style="width:auto"> Delete the original from the phone after a confirmed upload</label>' +
    '<h3 style="margin-top:18px">Call recording</h3>' +
    '<label style="display:flex;gap:10px;align-items:center;margin-bottom:6px"><input type="checkbox" id="stCallRec" style="width:auto"> Record the microphone during calls (auto-upload, then delete from phone)</label>' +
    '<p class="muted small">Captures the child’s side of every call always, and the other person only when the call is on speakerphone — Android does not let an app record the other side otherwise. Works for normal and app (WhatsApp) calls, with the screen off, and with no pop-up. Recordings appear under Audio &amp; video → 📞 Calls. (Android still shows its own microphone dot while recording — no app can hide that.) Use the Listen page for the live microphone.</p>' +
    '<p class="muted small">Files up to 40 MB stream fast from the cloud; larger clips are skipped. Video still uses free storage — keep the limit modest.</p></div></div>' +
    '<div class="card"><h3>Safe zones</h3><p class="muted small" style="margin-top:-4px">You get an alert when the phone enters or leaves a zone. To add one, type a name and radius, then tap the place on the map.</p>' +
    '<div class="toolbar"><input id="stZoneName" placeholder="Zone name (e.g. Home, School)"><select id="stZoneR"><option value="100">100 m</option><option value="150" selected>150 m</option><option value="300">300 m</option><option value="500">500 m</option><option value="1000">1 km</option></select></div>' +
    '<div class="map" id="stMap" style="height:320px"></div><div id="stZones" style="margin-top:10px"></div></div>' +
    '<div class="card danger-zone" style="border-color:color-mix(in srgb,var(--bad) 45%,var(--line))"><h3 style="color:var(--bad);margin-top:0">' + icon("trash", 16) + ' Danger zone</h3>' +
    '<p class="muted small" style="margin-top:-4px">Delete <b>' + esc(ctx.devName) + '</b> and <b>everything</b> ever captured from it — screenshots, chats, calls, audio &amp; video, locations, contacts, events, the recycle bin, its settings and the device itself. This affects <b>this one device only</b>; your other phones are untouched. It cannot be undone.</p>' +
    '<button class="danger" id="stDelDev">' + icon("trash", 15) + ' Delete this device &amp; all its data</button>' +
    '<div id="stDelProg" class="small" style="margin-top:10px;min-height:18px"></div></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  const sel = $("#stInterval", S.el);
  sel.value = String(dv.captureIntervalMs != null ? dv.captureIntervalMs : 30000);
  if (![...sel.options].some((o) => o.selected)) sel.value = "30000";
  $("#stTap", S.el).checked = dv.captureOnClick !== false;
  $("#stCap", S.el).value = String(dv.dailyShotCap || 600);
  $("#stCap", S.el).onchange = async (e) => { try { await setDeviceFields(ctx.dev, { dailyShotCap: +e.target.value }); toast("Daily limit: " + e.target.selectedOptions[0].text); } catch (err) { toast(err.message); } };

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
  $("#stCallRec", S.el).checked = !!dv.callRecEnabled;
  $("#stCallRec", S.el).onchange = (e) => save("callRecEnabled", e.target.checked, "Call recording " + (e.target.checked ? "on" : "off"));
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
  $("#stDelDev", S.el).onclick = () => deleteDeviceFlow(ctx);
  await loadZones();
}

// Delete a whole device: two confirmations, then a fast batched wipe that stops on the first error.
async function deleteDeviceFlow(ctx) {
  const name = (ctx.devName || "this device").trim();
  // Modal 1 — spell out exactly what is removed.
  if (!(await confirmBox({ title: "Delete " + name + "?", okText: "Continue", permanent: false,
    message: "This permanently deletes EVERYTHING captured from " + name + " — screenshots, chats, calls, audio & video, locations, contacts, events, the recycle bin and the device itself — from the database. The image & video files on the cloud (Cloudinary / R2) are queued for the next PC cleanup run. This CANNOT be undone. Your other devices are not affected." }))) return;
  // Modal 2 — require typing the exact name.
  const typed = await promptBox({ title: "Last check — type the name", hint: 'Type "' + name + '" exactly to confirm.', okText: "Delete forever" });
  if (typed == null) return;
  if (typed.trim() !== name) { toast("The name didn’t match — nothing was deleted."); return; }

  const prog = $("#stDelProg", S.el), btn = $("#stDelDev", S.el);
  btn.disabled = true; busy(true, "Deleting " + name + "…");
  const t0 = Date.now();
  try {
    const r = await deleteEntireDevice(ctx.dev, (s) => {
      const msg = s.coll === "device record" ? "Removing the device record…" : "Deleting " + s.coll + "… " + (s.total || 0) + " records removed";
      const tb = document.querySelector("#busy .busy-t"); if (tb) tb.textContent = msg;
      if (prog) prog.textContent = msg;
    });
    busy(false);
    const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
    if (prog) prog.innerHTML = '<span style="color:var(--ok)">✓ Deleted ' + r.total + ' records in ' + secs + 's' +
      (r.cldImg + r.cldVid ? " · " + (r.cldImg + r.cldVid) + " cloud files queued for cleanup" : "") + ". This device is gone.</span>";
    toast(name + " deleted");
    const o = document.querySelector('#device option[value="' + ctx.dev + '"]'); if (o) o.remove();
    setTimeout(() => location.reload(), 1400);   // leave the now-deleted device view
  } catch (e) {
    busy(false); btn.disabled = false;
    if (prog) prog.innerHTML = '<span style="color:var(--bad)">⛔ Stopped: ' + esc(e.message || String(e)) + '</span><div class="muted small" style="margin-top:4px">Nothing more was deleted. Fix the cause above and press Delete again — it resumes from what’s left.</div>';
    toast("Stopped — " + (e.message || e));
  }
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

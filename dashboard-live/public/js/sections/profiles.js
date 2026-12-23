// Profile-image check (non-AI, fully client-side).
import { latestShots } from "../shotstore.js";
// The parent uploads a profile photo they have voluntarily supplied for a subject (a contact name,
// number or username). We compute a PERCEPTUAL hash (aHash 8x8 + dHash 9x8) in the browser, keep a
// small thumbnail, and compare each new photo against the previous snapshot for that subject so a
// changed profile picture is flagged with a similarity score and a timeline.
//
// HONEST LIMITS (also shown in the UI): this is IMAGE SIMILARITY only — it is NOT facial
// recognition, identity verification or person tracking. It cannot tell you who someone is. A low
// similarity just means the picture changed. Photos stay in the parent's own Firebase; nothing is
// sent to any outside service.
import { db, sub, doc, getDoc, getDocs, setDoc, deleteDoc, query, where, orderBy, limit } from "../fb.js";
import { eventsByConv } from "../evstore.js";
import { $, esc, h, fmtDateTime, fmtDay, fmtTime, fmtDur, dayKey, timeAgo, numKey, avatar, avatarImg, contactPhotoSrc,
  isNotifNoise, isOutgoing, thumbSrc, fullSrc, imageLightbox, loading, empty, errorBox, toast, confirmBox, dateFilter } from "../util.js";
import { icon } from "../icons.js";
import { loadContacts } from "./contacts.js";
import { openDetail } from "../detail.js";

let S = null;
const sdocs = (s) => s.docs.map((d) => ({ id: d.id, ...d.data() }));
const THUMB_MAX = 96;               // px for the stored thumbnail (a few KB of JPEG, kept behind auth)

// ------------------------------------------------------ perceptual hashing ---
const grayAt = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
function bitsToHex(bits) { let o = ""; for (let i = 0; i < bits.length; i += 4) o += parseInt(bits.slice(i, i + 4).padEnd(4, "0"), 2).toString(16); return o; }
function hexToBits(hex) { let b = ""; for (const c of hex) b += parseInt(c, 16).toString(2).padStart(4, "0"); return b; }
function hamming(a, b) { const x = hexToBits(a), y = hexToBits(b); let d = 0, n = Math.min(x.length, y.length); for (let i = 0; i < n; i++) if (x[i] !== y[i]) d++; return d; }

function drawGray(bitmap, w, hh) {
  const c = document.createElement("canvas"); c.width = w; c.height = hh;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, w, hh);
  return ctx.getImageData(0, 0, w, hh).data;
}
/** aHash (average) + dHash (gradient), each 64-bit, returned as 16-hex-char strings. */
function perceptualHashes(bitmap) {
  const a = drawGray(bitmap, 8, 8);
  const g = []; for (let i = 0; i < 64; i++) g.push(grayAt(a, i * 4));
  const mean = g.reduce((p, q) => p + q, 0) / 64;
  let aBits = ""; for (let i = 0; i < 64; i++) aBits += g[i] >= mean ? "1" : "0";
  const dd = drawGray(bitmap, 9, 8);
  let dBits = ""; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { const i = (y * 9 + x) * 4, j = (y * 9 + x + 1) * 4; dBits += grayAt(dd, i) > grayAt(dd, j) ? "1" : "0"; }
  return { aHash: bitsToHex(aBits), dHash: bitsToHex(dBits) };
}
/** Combined 0..128 distance between two snapshots (aHash + dHash). */
export function distance(p1, p2) { return hamming(p1.aHash, p2.aHash) + hamming(p1.dHash, p2.dHash); }
const simPct = (dist) => Math.max(0, Math.round((1 - dist / 128) * 100));
function verdict(dist) {
  if (dist <= 8) return { label: "Same image", cls: "same" };
  if (dist <= 24) return { label: "Minor change", cls: "mod" };
  return { label: "Different image", cls: "miss" };
}

function makeThumb(bitmap, max = THUMB_MAX) {
  const r = Math.min(max / bitmap.width, max / bitmap.height, 1);
  const w = Math.max(1, Math.round(bitmap.width * r)), hh = Math.max(1, Math.round(bitmap.height * r));
  const c = document.createElement("canvas"); c.width = w; c.height = hh;
  c.getContext("2d").drawImage(bitmap, 0, 0, w, hh);
  return c.toDataURL("image/jpeg", 0.7);
}

// subject grouping key: phone-ish -> last 10 digits, else lowercased text
function skey(s) { const d = String(s).replace(/\D/g, ""); return d.length >= 7 ? "n" + d.slice(-10) : "t" + String(s).trim().toLowerCase().replace(/\s+/g, " "); }

// --------------------------------------------------------- Firestore I/O ----
async function listShots(dev) {
  const snap = await getDocs(query(sub(dev, "profileShots"), orderBy("importedAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
async function saveShot(dev, rec) {
  const id = "p" + Date.now().toString(36);
  await setDoc(doc(db, "devices", dev, "profileShots", id), { ...rec, importedAt: Date.now() });
  return id;
}
async function deleteShot(dev, id) { await deleteDoc(doc(db, "devices", dev, "profileShots", id)); }

// ---------------------------------------------------------------- UI ---------
export async function mount(view, ctx) {
  S = { ctx, el: null, shots: [], pending: null, dq: "", drange: null, ddate: { k: "all" }, dhour: "all" };
  S.el = h('<div><div class="page-h"><h2>Profile check</h2><span class="muted small">Person history &amp; profile-photo check</span></div>' +
    // ---- person lookup / dossier ----
    '<div class="card"><h3 style="margin:0 0 10px">Look up a person</h3>' +
    '<p class="muted small" style="margin:-4px 0 10px">Type a contact name, phone number or username to see every call, chat, message and link with them — tap any item for its screenshots.</p>' +
    '<div class="toolbar"><input type="search" id="pfLook" placeholder="Name, number or username" list="pfContacts" autocomplete="off">' +
    '<button class="small primary" id="pfGo">' + icon("users", 15) + " Show history</button></div>" +
    '<datalist id="pfContacts"></datalist>' +
    '<div class="filters" id="pfDatesWrap" style="margin-top:10px;display:none"><div class="chips" id="pfDates"></div></div>' +
    '<div id="pfDossier" style="margin-top:12px"></div></div>' +
    // ---- profile-photo change check ----
    '<div class="card" style="margin-top:16px"><h3 style="margin:0 0 6px">Profile photo check</h3>' +
    '<div class="warn-box" style="margin-bottom:12px">' + icon("shield", 15) +
    ' Image <b>similarity</b> only — spots a <b>changed</b> picture. Not face recognition; it can\'t identify anyone. Photos stay only in your own Firebase.</div>' +
    '<div class="pf-form"><input type="text" id="pfSubject" placeholder="Subject — contact name, number or username" list="pfContacts" autocomplete="off">' +
    '<input type="file" id="pfFile" accept="image/*"></div>' +
    '<div class="toolbar" style="margin-top:8px"><input type="url" id="pfUrl" placeholder="…or paste an image link (https://…)"><button class="small" id="pfUrlGo">Check link</button></div>' +
    '<div id="pfResult" style="margin-top:12px"></div></div>' +
    '<div class="card" style="margin-top:16px"><h3 style="margin:0 0 10px">Saved profile photos</h3><div id="pfList">' + loading("Loading…") + "</div></div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  $("#pfFile", S.el).onchange = (e) => checkFile(e.target.files[0]);
  $("#pfUrlGo", S.el).onclick = () => checkUrl($("#pfUrl", S.el).value.trim());
  $("#pfUrl", S.el).onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); checkUrl(e.target.value.trim()); } };
  $("#pfGo", S.el).onclick = () => runLookup($("#pfLook", S.el).value.trim());
  $("#pfLook", S.el).onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); runLookup(e.target.value.trim()); } };
  dateFilter($("#pfDates", S.el), S.ddate, (r) => { S.drange = r; S.dhour = "all"; renderDossier(); });
  fillContactSuggestions();
  await refresh();
}

async function fillContactSuggestions() {
  try {
    const cs = await loadContacts(S.ctx);
    $("#pfContacts", S.el).innerHTML = cs.slice(0, 400).map((c) =>
      '<option value="' + esc(c.displayName || (c.numbers || [])[0] || "") + '">').join("");
  } catch (e) { /* contacts optional */ }
}

// ------------------------------------------------- person lookup / dossier ---
async function runLookup(qstr) {
  if (!qstr) { toast("Type a name, number or username first."); return; }
  S.dq = qstr; S.dhour = "all";
  const box = $("#pfDossier", S.el); box.innerHTML = loading("Gathering everything with " + esc(qstr) + "…");
  $("#pfDatesWrap", S.el).style.display = "";
  const mine = qstr;
  let data;
  try { data = await buildDossier(qstr); } catch (e) { box.innerHTML = errorBox(e); return; }
  if (S.dq !== mine) return;
  S.dossier = data;
  renderDossier();
}

async function buildDossier(qstr) {
  const dev = S.ctx.dev;
  const book = await loadContacts(S.ctx).catch(() => []);
  const qd = qstr.replace(/\D/g, "");
  const contact = qd.length >= 7
    ? book.find((c) => (c.numbers || []).some((n) => numKey(n) === numKey(qstr)))
    : book.find((c) => String(c.displayName || "").toLowerCase() === qstr.toLowerCase());
  const display = (contact && contact.displayName) || qstr;
  const nums = contact ? (contact.numbers || []) : (qd.length >= 7 ? [qstr] : []);
  const [appcalls, msgs, evs, callsRaw] = await Promise.all([
    getDocs(query(sub(dev, "appCalls"), where("contact", "==", display), limit(200))).then(sdocs).catch(() => []),
    getDocs(query(sub(dev, "notifications"), where("conv", "==", display), limit(400))).then(sdocs).catch(() => []),
    eventsByConv(dev, display, 400).catch(() => []),
    nums.length ? getDocs(query(sub(dev, "callLogs"), orderBy("time", "desc"), limit(500))).then(sdocs).catch(() => []) : [],
  ]);
  const calls = callsRaw.filter((c) => c.number && nums.some((n) => numKey(n) === numKey(c.number)));
  const items = [];
  calls.forEach((c) => items.push({ t: c.time || 0, icon: c.type === "missed" ? "✕" : c.type === "outgoing" ? "↗" : "↙",
    text: (c.type || "call") + " call" + (c.duration ? " · " + fmtDur(c.duration) : ""), deleted: c.deleted, pkg: null, app: "Phone", di: { kind: "text", text: (c.type || "call") + " call — " + display } }));
  appcalls.forEach((c) => items.push({ t: c.time || 0, icon: c.media === "video" ? "🎬" : "📱",
    text: (c.app || "App") + " " + (c.media === "video" ? "video" : "voice") + " call" + (c.duration ? " · " + fmtDur(c.duration) : ""), pkg: c.package, app: c.app, di: { kind: "text", pkg: c.package, app: c.app, text: "App call — " + display, conv: display } }));
  msgs.forEach((m) => { if (isNotifNoise(m)) return; const out = isOutgoing(m);
    items.push({ t: m.time || 0, icon: out ? "➡" : "💬", cls: out ? "out" : "", img: m.img,
      text: (out ? "You: " : (m.sender && m.sender !== "You" ? m.sender + ": " : "")) + (m.text || m.title || ""),
      pkg: m.package, di: { kind: "chat", time: m.time, pkg: m.package, app: m.app, text: m.text, sender: m.sender, dir: m.dir, conv: display, img: m.img, id: m.id } }); });
  evs.forEach((e) => {
    if (e.type === "message") items.push({ t: e.time || 0, icon: e.dir === "out" ? "➡" : "👁", cls: e.dir === "out" ? "out" : "",
      text: (e.dir === "out" ? "You: " : "") + (e.text || "") + "  (seen on screen)", pkg: e.pkg,
      di: { kind: "text", time: e.time, pkg: e.pkg, app: e.app, text: e.text, conv: display, dir: e.dir, id: e.id } });
    else if (e.type === "link") items.push({ t: e.time || 0, icon: "🔗", text: e.url || e.text, url: e.url, pkg: e.pkg,
      di: { kind: "link", time: e.time, pkg: e.pkg, app: e.app, url: e.url, text: e.text, conv: display, dir: e.dir, id: e.id } });
  });
  items.sort((a, b) => b.t - a.t);
  // Screenshots taken while this person's app(s) were open, within the span of their activity.
  const pkgSet = new Set();
  msgs.forEach((m) => m.package && pkgSet.add(m.package));
  evs.forEach((e) => e.pkg && pkgSet.add(e.pkg));
  appcalls.forEach((c) => c.package && pkgSet.add(c.package));
  let shots = [];
  if (pkgSet.size && items.length) {
    const maxT = items[0].t, minT = items[items.length - 1].t;
    try {
      const ss = await latestShots(dev, 300);
      shots = ss.filter((s) => s.pkg && pkgSet.has(s.pkg) && (s.time || 0) >= minT - 120000 && (s.time || 0) <= maxT + 120000);
    } catch (e) {}
  }
  return { display, nums, contact, photo: contactPhotoSrc(contact), items, shots,
    counts: { calls: calls.length, appcalls: appcalls.length, msgs: msgs.filter((m) => !isNotifNoise(m)).length, links: evs.filter((e) => e.type === "link").length, del: calls.filter((c) => c.deleted).length } };
}

const hourLabel = (hh) => new Date(2000, 0, 1, hh).toLocaleTimeString([], { hour: "numeric" });

function renderDossier() {
  const box = $("#pfDossier", S.el); if (!box || !S.dossier) return;
  const d = S.dossier;
  const dateItems = (S.drange ? d.items.filter((x) => x.t >= S.drange.from && x.t < S.drange.to) : d.items);
  // Hour filter (like the Screenshots section's hour folders) over whatever the date filter left.
  const hoursPresent = [...new Set(dateItems.map((x) => new Date(x.t).getHours()))].sort((a, b) => a - b);
  if (S.dhour !== "all" && !hoursPresent.includes(+S.dhour)) S.dhour = "all";
  const items = S.dhour === "all" ? dateItems : dateItems.filter((x) => new Date(x.t).getHours() === +S.dhour);
  const head = '<div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">' +
    avatarImg(d.photo, d.display || "?", 52) +
    '<div><div style="font-size:18px;font-weight:700">' + esc(d.display || "Unknown") + "</div>" +
    '<div class="muted small">' + esc((d.nums || []).join(" · ") || (d.contact ? "" : "Not in contacts")) +
    (d.contact ? ' · <span class="badge ok">In contacts</span>' : "") + "</div></div></div>";
  const c = d.counts;
  const tiles = '<div class="tiles" style="margin-bottom:12px">' +
    [["📞", c.calls, "Calls"], ["📱", c.appcalls, "App calls"], ["💬", c.msgs, "Messages"], ["🔗", c.links, "Links"], ["🗑️", c.del, "Deleted"]]
      .map(([i, n, l]) => '<div class="tile" style="cursor:default"><div class="tic">' + i + '</div><div class="n" style="font-size:20px">' + n + '</div><div class="l">' + l + "</div></div>").join("") + "</div>";
  if (!d.items.length) { box.innerHTML = head + '<div class="empty"><div class="empty-ic">🔍</div>No calls, chats or messages found with ' + esc(d.display) + ". The name/number must match what was captured.</div>"; return; }
  const hourBar = hoursPresent.length > 1
    ? '<div class="chips" id="pfHours" style="margin-bottom:10px"><span class="chip' + (S.dhour === "all" ? " on" : "") + '" data-h="all">All hours</span>' +
      hoursPresent.map((hh) => '<span class="chip' + (String(S.dhour) === String(hh) ? " on" : "") + '" data-h="' + hh + '">' + esc(hourLabel(hh)) + "</span>").join("") + "</div>"
    : "";
  // Screenshot strip for the current date/hour window.
  let shots = d.shots || [];
  if (S.drange) shots = shots.filter((s) => s.time >= S.drange.from && s.time < S.drange.to);
  if (S.dhour !== "all") shots = shots.filter((s) => new Date(s.time).getHours() === +S.dhour);
  const strip = shots.length
    ? '<div class="pf-striptitle muted small">📸 Screenshots from this window (' + shots.length + ")</div><div class=\"pf-strip\" id=\"pfStrip\">" +
      shots.slice(0, 60).map((s) => '<div class="pf-shot" data-sid="' + esc(s.id) + '"><img loading="lazy" decoding="async" src="' + esc(thumbSrc(s)) + '" alt=""></div>').join("") + "</div>"
    : "";
  if (!items.length) { box.innerHTML = head + tiles + hourBar + strip + '<div class="muted" style="padding:10px">Nothing in this window.</div>'; wireHours(box); wireStrip(box, shots); return; }
  let list = '<div class="card">', lastDay = "";
  items.forEach((x, i) => {
    const dk = dayKey(x.t);
    if (dk !== lastDay) { list += '<div class="sep">' + esc(fmtDay(x.t)) + "</div>"; lastDay = dk; }
    list += '<div class="row tap" data-i="' + i + '"><span class="call-ic">' + x.icon + "</span>" +
      '<div class="grow"><div class="t1' + (x.cls === "out" ? '" style="color:var(--accent)' : "") + '">' + esc(x.text || "") +
      (x.deleted ? ' <span class="badge bad">deleted</span>' : "") + "</div>" +
      '<div class="t2">' + esc(fmtTime(x.t)) + ' · <span style="color:var(--accent)">ℹ️ details</span></div></div></div>';
  });
  box.innerHTML = head + tiles + hourBar + strip + list + "</div>";
  wireHours(box); wireStrip(box, shots);
  box.querySelector(".card").onclick = (e) => {
    const r = e.target.closest(".row[data-i]"); if (!r) return;
    const x = items[+r.dataset.i]; if (x && x.di) openDetail(S.ctx, x.di);
  };
}
function wireHours(box) {
  const hb = $("#pfHours", box); if (hb) hb.onclick = (e) => { const c = e.target.closest("[data-h]"); if (!c) return; S.dhour = c.dataset.h; renderDossier(); };
}
async function fullForShot(s) {
  let src = fullSrc(s);
  if (!src) { try { const dd = await getDoc(doc(db, "devices", S.ctx.dev, "screenFull", s.id)); if (dd.exists() && dd.data().image) src = "data:image/" + (dd.data().fmt || "webp") + ";base64," + dd.data().image; } catch (e) {} }
  return src || thumbSrc(s);
}
function wireStrip(box, shots) {
  const st = $("#pfStrip", box); if (!st) return;
  const byId = new Map(shots.map((s) => [s.id, s]));
  st.onclick = async (e) => { const c = e.target.closest(".pf-shot[data-sid]"); if (!c) return; const s = byId.get(c.dataset.sid); if (s) imageLightbox(await fullForShot(s), fmtDateTime(s.time || 0)); };
}

async function checkUrl(url) {
  const box = $("#pfResult", S.el);
  if (!$("#pfSubject", S.el).value.trim()) { box.innerHTML = '<span class="muted small">Enter a subject (name / number / username) first.</span>'; return; }
  if (!url) return;
  box.innerHTML = loading("Fetching image…");
  try {
    const blob = await (await fetch(url, { mode: "cors" })).blob();
    const bmp = await createImageBitmap(blob);
    await checkBitmap(bmp, url.split("/").pop() || "linked-image");
  } catch (e) { box.innerHTML = '<span style="color:var(--bad)">Couldn\'t load that image link (the site may block it). Try downloading it and using Choose file.</span>'; }
}

async function refresh() {
  try { S.shots = await listShots(S.ctx.dev); } catch (e) { $("#pfList", S.el).innerHTML = errorBox(e); return; }
  renderList();
}

async function checkFile(file) {
  const box = $("#pfResult", S.el);
  if (!$("#pfSubject", S.el).value.trim()) { box.innerHTML = '<span class="muted small">Enter a subject (name / number / username) first, then choose a photo.</span>'; $("#pfFile", S.el).value = ""; return; }
  if (!file) return;
  box.innerHTML = loading("Reading image…");
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { box.innerHTML = '<span style="color:var(--bad)">Couldn\'t read that image.</span>'; return; }
  await checkBitmap(bmp, file.name);
}

async function checkBitmap(bmp, fileName) {
  const box = $("#pfResult", S.el);
  const subjectRaw = $("#pfSubject", S.el).value.trim();
  const ph = perceptualHashes(bmp);
  const thumb = makeThumb(bmp);
  const rec = { subject: skey(subjectRaw), subjectRaw, aHash: ph.aHash, dHash: ph.dHash, thumb, fileName: fileName || "image", w: bmp.width, h: bmp.height };
  bmp.close && bmp.close();
  // compare with the latest previous snapshot for this subject
  const prev = S.shots.filter((x) => x.subject === rec.subject).sort((a, b) => b.importedAt - a.importedAt)[0];
  let cmp = "";
  if (prev) {
    const dist = distance(rec, prev), v = verdict(dist);
    cmp = '<div class="pf-cmp"><div class="pf-side"><img src="' + prev.thumb + '"><div class="muted small">previous · ' + esc(timeAgo(prev.importedAt)) + '</div></div>' +
      '<div class="pf-arrow">' + icon("right", 20) + '</div>' +
      '<div class="pf-side"><img src="' + rec.thumb + '"><div class="muted small">new</div></div>' +
      '<div class="pf-verdict"><span class="bk-stat ' + v.cls + '"><b>' + v.label + "</b></span><div class='muted small' style='margin-top:6px'>" +
      simPct(dist) + "% similar · distance " + dist + "/128</div></div></div>";
  } else {
    cmp = '<div class="pf-cmp"><div class="pf-side"><img src="' + rec.thumb + '"><div class="muted small">new</div></div>' +
      '<div class="pf-verdict"><span class="badge ok">First photo for this subject</span></div></div>';
  }
  S.pending = rec;
  box.innerHTML = cmp + '<div style="margin-top:10px"><button class="small primary" id="pfSave">' + icon("check", 15) + ' Save to timeline</button>' +
    '<button class="small ghost" id="pfCancel" style="margin-left:8px">Discard</button></div>';
  $("#pfSave", S.el).onclick = savePending;
  $("#pfCancel", S.el).onclick = () => { S.pending = null; box.innerHTML = ""; $("#pfFile", S.el).value = ""; };
}

async function savePending() {
  if (!S.pending) return;
  const btn = $("#pfSave", S.el); if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
  try {
    await saveShot(S.ctx.dev, S.pending);
    toast("Saved to " + (S.pending.subjectRaw || "subject"));
    S.pending = null; $("#pfResult", S.el).innerHTML = ""; $("#pfFile", S.el).value = "";
    await refresh();
  } catch (e) { toast("Save failed: " + e.message); if (btn) { btn.disabled = false; btn.textContent = "Save to timeline"; } }
}

function renderList() {
  const box = $("#pfList", S.el);
  if (!S.shots.length) { box.innerHTML = empty("🪪", "No profile photos yet. Add one above to start a timeline."); return; }
  const groups = new Map();
  for (const s of S.shots) { const g = groups.get(s.subject) || { key: s.subject, name: s.subjectRaw, shots: [] }; g.shots.push(s); if (s.importedAt > (g.at || 0)) { g.at = s.importedAt; g.name = s.subjectRaw; } groups.set(s.subject, g); }
  const list = [...groups.values()].sort((a, b) => b.at - a.at);
  box.innerHTML = list.map((g) => {
    g.shots.sort((a, b) => b.importedAt - a.importedAt);
    const latest = g.shots[0];
    // change badge for the most recent transition
    let badge = "";
    if (g.shots.length > 1) { const d = distance(g.shots[0], g.shots[1]), v = verdict(d); badge = '<span class="bk-stat ' + v.cls + '" style="font-size:12px">' + v.label + " · " + simPct(d) + "%</span>"; }
    const timeline = g.shots.map((s, i) => {
      let b = "";
      if (i < g.shots.length - 1) { const d = distance(s, g.shots[i + 1]); b = '<div class="muted small">' + simPct(d) + "%</div>"; }
      return '<div class="pf-tl"><img src="' + s.thumb + '" title="' + esc(fmtDateTime(s.importedAt)) + '">' +
        '<div class="muted small">' + esc(new Date(s.importedAt).toLocaleDateString()) + "</div>" + b +
        '<button class="pf-del" data-del="' + esc(s.id) + '" title="Delete">' + icon("trash", 13) + "</button></div>";
    }).join('<div class="pf-tl-sep">' + icon("left", 16) + "</div>");
    return '<div class="pf-group"><div class="row" style="border:0;padding:4px 0"><img class="pf-ava" src="' + latest.thumb + '">' +
      '<div class="grow"><div class="t1">' + esc(g.name || "Subject") + " " + badge + '</div><div class="t2">' + g.shots.length + " photo" + (g.shots.length === 1 ? "" : "s") + " · updated " + esc(timeAgo(g.at)) + "</div></div></div>" +
      '<div class="pf-tlwrap">' + timeline + "</div></div>";
  }).join("");
  box.onclick = async (e) => {
    const del = e.target.closest("[data-del]"); if (!del) return;
    if (!(await confirmBox({ title: "Delete this photo?", message: "Removes it from the timeline. Can't be undone.", okText: "Delete" }))) return;
    try { await deleteShot(S.ctx.dev, del.dataset.del); toast("Deleted"); await refresh(); } catch (err) { toast("Delete failed: " + err.message); }
  };
}

export function unmount() { S = null; }

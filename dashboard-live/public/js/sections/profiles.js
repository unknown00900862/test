// Profile-image check (non-AI, fully client-side).
// The parent uploads a profile photo they have voluntarily supplied for a subject (a contact name,
// number or username). We compute a PERCEPTUAL hash (aHash 8x8 + dHash 9x8) in the browser, keep a
// small thumbnail, and compare each new photo against the previous snapshot for that subject so a
// changed profile picture is flagged with a similarity score and a timeline.
//
// HONEST LIMITS (also shown in the UI): this is IMAGE SIMILARITY only — it is NOT facial
// recognition, identity verification or person tracking. It cannot tell you who someone is. A low
// similarity just means the picture changed. Photos stay in the parent's own Firebase; nothing is
// sent to any outside service.
import { db, sub, doc, getDocs, setDoc, deleteDoc, query, where, orderBy } from "../fb.js";
import { $, esc, h, fmtDateTime, timeAgo, loading, empty, errorBox, toast, confirmBox } from "../util.js";
import { icon } from "../icons.js";

let S = null;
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
  S = { ctx, el: null, shots: [], pending: null };
  S.el = h('<div><div class="page-h"><h2>Profile check</h2><span class="muted small">Profile-photo change detection</span></div>' +
    '<div class="warn-box" style="margin-bottom:14px">' + icon("shield", 15) +
    ' Upload a profile photo you have been <b>authorised</b> to keep. This compares <b>image similarity</b> to spot a changed picture — it is <b>not</b> face recognition and can\'t identify anyone. Photos stay only in your own Firebase.</div>' +
    '<div class="card"><h3 style="margin:0 0 10px">Add / check a profile photo</h3>' +
    '<div class="pf-form"><input type="text" id="pfSubject" placeholder="Subject — contact name, number or username" list="pfContacts" autocomplete="off">' +
    '<datalist id="pfContacts"></datalist>' +
    '<input type="file" id="pfFile" accept="image/*"></div>' +
    '<div id="pfResult" style="margin-top:12px"></div></div>' +
    '<div class="card" style="margin-top:16px"><h3 style="margin:0 0 10px">Subjects</h3><div id="pfList">' + loading("Loading…") + "</div></div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  $("#pfFile", S.el).onchange = (e) => checkFile(e.target.files[0]);
  fillContactSuggestions();
  await refresh();
}

async function fillContactSuggestions() {
  try {
    const mod = await import("./contacts.js");
    const cs = await mod.loadContacts(S.ctx);
    $("#pfContacts", S.el).innerHTML = cs.slice(0, 400).map((c) =>
      '<option value="' + esc(c.displayName || (c.numbers || [])[0] || "") + '">').join("");
  } catch (e) { /* contacts optional */ }
}

async function refresh() {
  try { S.shots = await listShots(S.ctx.dev); } catch (e) { $("#pfList", S.el).innerHTML = errorBox(e); return; }
  renderList();
}

async function checkFile(file) {
  const box = $("#pfResult", S.el);
  const subjectRaw = $("#pfSubject", S.el).value.trim();
  if (!subjectRaw) { box.innerHTML = '<span class="muted small">Enter a subject (name / number / username) first, then choose a photo.</span>'; $("#pfFile", S.el).value = ""; return; }
  if (!file) return;
  box.innerHTML = loading("Reading image…");
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { box.innerHTML = '<span style="color:var(--bad)">Couldn\'t read that image.</span>'; return; }
  const ph = perceptualHashes(bmp);
  const thumb = makeThumb(bmp);
  const rec = { subject: skey(subjectRaw), subjectRaw, aHash: ph.aHash, dHash: ph.dHash, thumb, fileName: file.name, w: bmp.width, h: bmp.height };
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

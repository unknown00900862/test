// Backup Comparison & tampering check (non-AI, fully client-side).
// The parent uploads an authorized WhatsApp "Export chat" .txt (Chat > ⋮ > More > Export chat >
// Without media). We parse it, fingerprint every message (SHA-256 of timestamp|sender|text), and
// compare two exports of the SAME chat taken at different times. Differences are classified as
// Added / Modified / Missing-from-latest / Unchanged / Unable-to-verify.
//
// HONEST LIMITS (shown in the UI too): a message MISSING from a newer export is not proof of
// deletion — the person may simply not have re-exported it, or it scrolled past an export limit.
// We never claim to recover a deleted message; we can only show one that an earlier authorized
// export actually contained. Media is exported as "<Media omitted>" with no bytes, so media changes
// can only ever be "unable to verify". Nothing leaves the parent's own Firebase project.
import { db, sub, doc, getDoc, getDocs, setDoc, deleteDoc, writeBatch, query, orderBy } from "../fb.js";
import { $, esc, h, fmtDateTime, fmtBytes, timeAgo, loading, empty, errorBox, toast, confirmBox, promptBox } from "../util.js";
import { icon } from "../icons.js";

let S = null;
const ROWS_PER_CHUNK = 1500;        // messages per Firestore chunk doc (keeps docs well under 1 MB)
const PREVIEW = 180;                // chars of message text kept as evidence

// ---------------------------------------------------------------- parsing ---
// WhatsApp line starts: iOS "[12/03/2026, 9:41:07 AM] Name: text" and Android
// "12/03/2026, 9:41 - Name: text" (also 24h, en-dash, with/without seconds).
const RE_IOS = /^‎?\[(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][.\s]?[Mm][.]?)?)\]\s*(?:([^:]{1,80}):\s)?([\s\S]*)$/;
const RE_AND = /^‎?(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[APap][.\s]?[Mm][.]?)?)\s*[-–]\s*(?:([^:]{1,80}):\s)?([\s\S]*)$/;
const MEDIA_RE = /(<Media omitted>|image omitted|video omitted|audio omitted|sticker omitted|GIF omitted|document omitted|Contact card omitted|‎?<attached:|\(file attached\))/i;

function mediaType(t) {
  const s = t.toLowerCase();
  if (/image omitted|\.jpg|\.jpeg|\.png|\.webp|\.heic|photo/.test(s)) return "image";
  if (/video omitted|\.mp4|\.mkv|\.mov|\.3gp/.test(s)) return "video";
  if (/audio omitted|voice|\.opus|\.m4a|\.mp3|\.ogg|ptt/.test(s)) return "audio";
  if (/document omitted|\.pdf|\.docx?|\.xlsx?|\.zip|file attached/.test(s)) return "document";
  if (/sticker|gif/.test(s)) return "image";
  return "media";
}

/** Parse export text -> { messages:[{rawTs,ts,sender,text,type}], participants:[], firstTs,lastTs }. */
export function parseWhatsapp(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const msgs = [];
  for (const line of lines) {
    const m = RE_IOS.exec(line) || RE_AND.exec(line);
    if (m) {
      const [, date, time, sender, body] = m;
      const rawTs = date + ", " + time;
      let type = "text";
      const sndr = (sender || "").trim();
      if (!sndr) type = "system";                       // encryption notice, "X added Y", subject change…
      else if (MEDIA_RE.test(body)) type = mediaType(body);
      msgs.push({ rawTs, ts: toEpoch(date, time), sender: sndr || null, text: (body || "").trim(), type });
    } else if (msgs.length) {
      // continuation of a multi-line message
      msgs[msgs.length - 1].text += "\n" + line;
    }
  }
  const parts = new Set();
  let firstTs = null, lastTs = null;
  for (const x of msgs) {
    if (x.sender) parts.add(x.sender);
    if (x.ts != null) { if (firstTs == null || x.ts < firstTs) firstTs = x.ts; if (lastTs == null || x.ts > lastTs) lastTs = x.ts; }
  }
  return { messages: msgs, participants: [...parts].slice(0, 80), firstTs, lastTs };
}

// Best-effort epoch for display/sorting only (matching uses the RAW timestamp string, which is
// identical across two exports from the same phone, so day/month order never affects correctness).
function toEpoch(date, time) {
  try {
    const dp = date.split(/[./-]/).map(Number); let [a, b, y] = dp;
    if (y < 100) y += 2000;
    let day = a, mon = b; if (a > 12 && b <= 12) { day = a; mon = b; } else if (b > 12 && a <= 12) { day = b; mon = a; }
    let hh = 0, mm = 0, ss = 0; const tm = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap])?/.exec(time);
    if (tm) { hh = +tm[1]; mm = +tm[2]; ss = +(tm[3] || 0); const ap = (tm[4] || "").toLowerCase(); if (ap === "p" && hh < 12) hh += 12; if (ap === "a" && hh === 12) hh = 0; }
    const t = new Date(y, mon - 1, day, hh, mm, ss).getTime();
    return isNaN(t) ? null : t;
  } catch (e) { return null; }
}

const norm = (t) => (t || "").replace(/\s+/g, " ").trim();

async function sha256(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

/** messages -> compact rows [{h, ts, rawTs, s, ty, p}] with per-message SHA-256. */
export async function fingerprint(messages, onProgress) {
  const rows = [];
  for (let i = 0; i < messages.length; i++) {
    const x = messages[i];
    const h = await sha256(x.rawTs + "|" + (x.sender || "") + "|" + norm(x.text));
    rows.push({ h, ts: x.ts, rawTs: x.rawTs, s: x.sender, ty: x.type, p: norm(x.text).slice(0, PREVIEW) });
    if (onProgress && i % 500 === 0) onProgress(i, messages.length);
  }
  return rows;
}

// ---------------------------------------------------------------- diff -------
const keyOf = (r) => r.rawTs + "|" + (r.s || "");

/** Compare a baseline fingerprint against a newer one. */
export function diffRows(baseRows, newRows) {
  const count = (rows) => { const m = new Map(); for (const r of rows) m.set(r.h, (m.get(r.h) || 0) + 1); return m; };
  const bc = count(baseRows), nc = count(newRows);
  // leftover copies that didn't hash-match one-for-one
  const baseLeft = [], newLeft = [];
  let unchanged = 0;
  const seenB = new Map();
  for (const r of baseRows) { const k = Math.min(bc.get(r.h), nc.get(r.h) || 0), used = seenB.get(r.h) || 0; if (used < k) { unchanged++; seenB.set(r.h, used + 1); } else baseLeft.push(r); }
  const seenN = new Map();
  for (const r of newRows) { const k = Math.min(nc.get(r.h), bc.get(r.h) || 0), used = seenN.get(r.h) || 0; if (used < k) { seenN.set(r.h, used + 1); } else newLeft.push(r); }

  // Pair leftovers by timestamp+sender: a match there with different text = a MODIFIED message.
  const byKey = new Map(); newLeft.forEach((r, i) => { const a = byKey.get(keyOf(r)) || []; a.push(i); byKey.set(keyOf(r), a); });
  const takenNew = new Set(), modified = [], missing = [], unverifiable = [];
  for (const r of baseLeft) {
    const cand = byKey.get(keyOf(r)) || []; let hit = -1;
    for (const i of cand) if (!takenNew.has(i)) { hit = i; break; }
    if (hit >= 0) { takenNew.add(hit); modified.push({ before: r, after: newLeft[hit] }); }
    else if (r.ty !== "text") unverifiable.push({ side: "base", row: r });   // media/system missing -> can't verify
    else missing.push(r);
  }
  const added = [];
  newLeft.forEach((r, i) => { if (takenNew.has(i)) return; if (r.ty !== "text") unverifiable.push({ side: "new", row: r }); else added.push(r); });

  return {
    unchanged, added, missing, modified, unverifiable,
    base: { count: baseRows.length }, latest: { count: newRows.length },
  };
}

// --------------------------------------------------------- Firestore I/O ----
async function listSnapshots(dev) {
  const snap = await getDocs(query(sub(dev, "chatBackups"), orderBy("importedAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
async function saveSnapshot(dev, meta, rows) {
  const id = "b" + Date.now().toString(36);
  for (let i = 0, c = 0; i < rows.length; i += ROWS_PER_CHUNK, c++) {
    await setDoc(doc(db, "devices", dev, "chatBackups", id, "rows", String(c)), { items: rows.slice(i, i + ROWS_PER_CHUNK) });
  }
  await setDoc(doc(db, "devices", dev, "chatBackups", id), {
    ...meta, chunks: Math.ceil(rows.length / ROWS_PER_CHUNK), importedAt: Date.now(),
  });
  return id;
}
async function loadSnapshotRows(dev, snap) {
  const rows = [];
  for (let c = 0; c < (snap.chunks || 0); c++) {
    const d = await getDoc(doc(db, "devices", dev, "chatBackups", snap.id, "rows", String(c)));
    if (d.exists()) rows.push(...(d.data().items || []));
  }
  return rows;
}
async function deleteSnapshot(dev, snap) {
  for (let c = 0; c < (snap.chunks || 0); c++) { try { await deleteDoc(doc(db, "devices", dev, "chatBackups", snap.id, "rows", String(c))); } catch (e) {} }
  await deleteDoc(doc(db, "devices", dev, "chatBackups", snap.id));
}

// ---------------------------------------------------------------- UI ---------
export async function mount(view, ctx) {
  S = { ctx, el: null, snapshots: [], base: null, latest: null, result: null };
  S.el = h('<div><div class="page-h"><h2>Backup check</h2><span class="muted small">Chat export comparison &amp; tampering check</span></div>' +
    '<div class="warn-box" style="margin-bottom:14px">' + icon("shield", 15) +
    ' Upload an <b>authorised</b> WhatsApp chat export (Chat → ⋮ → More → <b>Export chat</b> → <i>Without media</i>). Everything is processed in your browser and stored only in your own Firebase. A message missing from a newer export is <b>not proof of deletion</b> — only a possible change.</div>' +
    '<div class="card"><h3 style="margin:0 0 10px">1 · Import an export as a baseline snapshot</h3>' +
    '<input type="file" id="bkImport" accept=".txt,text/plain"><div id="bkImportStatus" class="muted small" style="margin-top:8px"></div>' +
    '<div id="bkSnaps" style="margin-top:12px">' + loading("Loading saved snapshots…") + '</div></div>' +
    '<div class="card" style="margin-top:16px"><h3 style="margin:0 0 10px">2 · Compare two exports</h3>' +
    '<div class="bk-cmp"><div><label class="muted small">Baseline (earlier)</label><div id="bkBaseSlot"></div></div>' +
    '<div><label class="muted small">Latest (newer)</label><div id="bkLatestSlot"></div></div></div>' +
    '<button class="small primary" id="bkRun" style="margin-top:12px" disabled>' + icon("refresh", 15) + ' Compare</button>' +
    '<span id="bkRunStatus" class="muted small" style="margin-left:10px"></span></div>' +
    '<div id="bkResult" style="margin-top:16px"></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);

  $("#bkImport", S.el).onchange = (e) => importFile(e.target.files[0]);
  $("#bkRun", S.el).onclick = runCompare;
  renderSlots();
  await refreshSnaps();
}

async function refreshSnaps() {
  try { S.snapshots = await listSnapshots(S.ctx.dev); } catch (e) { $("#bkSnaps", S.el).innerHTML = errorBox(e); return; }
  renderSnaps(); renderSlots();
}

function renderSnaps() {
  const box = $("#bkSnaps", S.el);
  if (!S.snapshots.length) { box.innerHTML = empty("🗂️", "No saved snapshots yet. Import an export above to create your first baseline."); return; }
  box.innerHTML = '<div class="muted small" style="margin-bottom:6px">Saved snapshots</div>' + S.snapshots.map((s) =>
    '<div class="row" data-id="' + esc(s.id) + '"><div class="grow"><div class="t1">' + esc(s.name || "Chat") + '</div>' +
    '<div class="t2">' + (s.count || 0) + ' messages · ' + esc(s.fileName || "") + ' · imported ' + esc(timeAgo(s.importedAt || 0)) + '</div></div>' +
    '<button class="ghost danger" data-del="' + esc(s.id) + '" title="Delete snapshot">' + icon("trash", 15) + '</button></div>').join("");
  box.onclick = async (e) => {
    const del = e.target.closest("[data-del]"); if (!del) return;
    const s = S.snapshots.find((x) => x.id === del.dataset.del); if (!s) return;
    if (!(await confirmBox({ title: "Delete this snapshot?", message: '"' + (s.name || "Chat") + '" (' + (s.count || 0) + " messages). This can't be undone.", okText: "Delete" }))) return;
    try { await deleteSnapshot(S.ctx.dev, s); if (S.base && S.base.snap && S.base.snap.id === s.id) S.base = null; if (S.latest && S.latest.snap && S.latest.snap.id === s.id) S.latest = null; toast("Snapshot deleted"); await refreshSnaps(); }
    catch (err) { toast("Delete failed: " + err.message); }
  };
}

async function importFile(file) {
  if (!file) return;
  const st = $("#bkImportStatus", S.el);
  st.textContent = "Reading " + file.name + " (" + fmtBytes(file.size) + ")…";
  let parsed;
  try { parsed = parseWhatsapp(await file.text()); }
  catch (e) { st.textContent = "Couldn't read the file: " + e.message; return; }
  if (!parsed.messages.length) { st.innerHTML = '<span style="color:var(--bad)">No WhatsApp messages found. Make sure it\'s a .txt chat export.</span>'; return; }
  st.textContent = "Fingerprinting " + parsed.messages.length + " messages…";
  const rows = await fingerprint(parsed.messages, (i, n) => { st.textContent = "Fingerprinting " + i + " / " + n + "…"; });
  const def = (file.name || "Chat").replace(/\.txt$/i, "").replace(/^WhatsApp Chat with /i, "").trim() || "Chat";
  const name = await promptBox({ title: "Name this snapshot", value: def, hint: "e.g. the contact or group name" });
  if (name === null) { st.textContent = ""; $("#bkImport", S.el).value = ""; return; }
  st.textContent = "Saving snapshot…";
  try {
    await saveSnapshot(S.ctx.dev, {
      name: name || def, fileName: file.name, kind: "whatsapp", count: rows.length,
      participants: parsed.participants, firstTs: parsed.firstTs, lastTs: parsed.lastTs,
    }, rows);
    toast("Saved snapshot: " + (name || def));
    st.textContent = ""; $("#bkImport", S.el).value = "";
    await refreshSnaps();
  } catch (e) { st.innerHTML = '<span style="color:var(--bad)">Save failed: ' + esc(e.message) + "</span>"; }
}

// Each compare slot is either a saved snapshot (dropdown) or a freshly uploaded file.
function renderSlots() {
  renderSlot("base", $("#bkBaseSlot", S.el));
  renderSlot("latest", $("#bkLatestSlot", S.el));
  const ready = S.base && S.latest;
  const btn = $("#bkRun", S.el); if (btn) btn.disabled = !ready;
}
function slotLabel(sel) { return !sel ? "— choose —" : sel.snap ? sel.snap.name + " (" + sel.rows.length + ")" : sel.fileName + " (" + sel.rows.length + ")"; }
function renderSlot(which, box) {
  if (!box) return;
  const sel = S[which];
  const opts = '<option value="">— choose a saved snapshot —</option>' +
    S.snapshots.map((s) => '<option value="' + esc(s.id) + '"' + (sel && sel.snap && sel.snap.id === s.id ? " selected" : "") + ">" + esc(s.name || "Chat") + " · " + (s.count || 0) + "</option>").join("");
  box.innerHTML = '<select data-slot="' + which + '" style="width:100%">' + opts + "</select>" +
    '<div class="muted small" style="margin:6px 0">or</div>' +
    '<input type="file" data-slotfile="' + which + '" accept=".txt,text/plain">' +
    (sel ? '<div class="badge ok" style="margin-top:8px">✓ ' + esc(slotLabel(sel)) + "</div>" : "");
  box.querySelector("select").onchange = async (e) => {
    const id = e.target.value; if (!id) { S[which] = null; renderSlots(); return; }
    const s = S.snapshots.find((x) => x.id === id); const b = box.querySelector("select");
    b.disabled = true;
    try { S[which] = { snap: s, rows: await loadSnapshotRows(S.ctx.dev, s) }; }
    catch (err) { toast("Couldn't load snapshot: " + err.message); }
    b.disabled = false; renderSlots();
  };
  box.querySelector("[data-slotfile]").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const parsed = parseWhatsapp(await f.text());
      if (!parsed.messages.length) { toast("No messages found in that file."); return; }
      const rows = await fingerprint(parsed.messages);
      S[which] = { fileName: f.name, rows, parsed }; renderSlots();
    } catch (err) { toast("Couldn't read file: " + err.message); }
  };
}

async function runCompare() {
  if (!S.base || !S.latest) return;
  $("#bkRunStatus", S.el).textContent = "Comparing…";
  const res = diffRows(S.base.rows, S.latest.rows);
  S.result = res;
  $("#bkRunStatus", S.el).textContent = "";
  renderResult();
}

function renderResult() {
  const box = $("#bkResult", S.el), r = S.result; if (!r) { box.innerHTML = ""; return; }
  const chip = (cls, n, label) => '<span class="bk-stat ' + cls + '"><b>' + n + "</b>" + label + "</span>";
  box.innerHTML = '<div class="card"><div class="page-h" style="margin-bottom:8px"><h3 style="margin:0">Comparison result</h3>' +
    '<span class="sp"></span><button class="small" id="bkCsv">' + icon("download", 15) + " CSV</button></div>" +
    '<div class="muted small" style="margin-bottom:10px">Baseline ' + r.base.count + " messages → Latest " + r.latest.count + " messages</div>" +
    '<div class="bk-stats">' +
      chip("add", r.added.length, " Added") + chip("mod", r.modified.length, " Modified") +
      chip("miss", r.missing.length, " Missing from latest") + chip("same", r.unchanged, " Unchanged") +
      chip("unv", r.unverifiable.length, " Unable to verify") + "</div>" +
    sectionList("Missing from latest", r.missing.map((x) => rowLine(x)), "These were in the baseline but not in the latest export. Possible deletion — or simply not re-exported. Not proof on its own.") +
    sectionList("Modified", r.modified.map((m) => '<div class="bk-item"><div class="bk-meta">' + esc(m.before.rawTs) + " · " + esc(m.before.s || "—") + '</div><div class="bk-before">− ' + esc(m.before.p) + '</div><div class="bk-after">+ ' + esc(m.after.p) + "</div></div>"), "Same time and sender, different text — the message text changed between exports.") +
    sectionList("Added", r.added.map((x) => rowLine(x)), "New in the latest export (normal for an active chat).") +
    sectionList("Unable to verify", r.unverifiable.map((u) => '<div class="bk-item"><div class="bk-meta">' + (u.side === "base" ? "missing · " : "added · ") + esc(u.row.rawTs) + " · " + esc(u.row.s || "—") + '</div><div class="bk-line">' + esc(u.row.ty) + ": " + esc(u.row.p || "(media)") + "</div></div>"), "Media / system entries carry no content in a text export, so a change here can't be confirmed either way.") +
    "</div>";
  $("#bkCsv", S.el).onclick = exportCsv;
}

function rowLine(x) { return '<div class="bk-item"><div class="bk-meta">' + esc(x.rawTs) + " · " + esc(x.s || "—") + '</div><div class="bk-line">' + esc(x.p || "(" + x.ty + ")") + "</div></div>"; }

function sectionList(title, items, note) {
  if (!items.length) return "";
  const id = "bkd_" + title.replace(/\W/g, "");
  return '<details class="bk-sec"><summary>' + esc(title) + ' <span class="muted">(' + items.length + ")</span></summary>" +
    '<div class="muted small" style="margin:6px 0 10px">' + esc(note) + "</div>" + items.slice(0, 500).join("") +
    (items.length > 500 ? '<div class="muted small">Showing 500 of ' + items.length + " — export CSV for all.</div>" : "") + "</details>";
}

function exportCsv() {
  const r = S.result; if (!r) return;
  const rows = [["category", "timestamp", "sender", "type", "text", "text_after"]];
  r.missing.forEach((x) => rows.push(["missing", x.rawTs, x.s || "", x.ty, x.p, ""]));
  r.added.forEach((x) => rows.push(["added", x.rawTs, x.s || "", x.ty, x.p, ""]));
  r.modified.forEach((m) => rows.push(["modified", m.before.rawTs, m.before.s || "", m.before.ty, m.before.p, m.after.p]));
  r.unverifiable.forEach((u) => rows.push(["unable_to_verify", u.row.rawTs, u.row.s || "", u.row.ty, u.row.p, ""]));
  const csv = rows.map((r) => r.map((c) => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "backup-comparison-" + new Date().toISOString().slice(0, 10) + ".csv"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function unmount() { S = null; }

import { sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, fmtDateTime, fmtTime, fmtBytes, b64ToBytes, cldMediaLow, cldMediaOrig, loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, dateFilter, rangeKey, busy,
  avatarImg, contactPhotoSrc, sheet, appEmoji, timeAgo } from "../util.js";
import { retryMedia, binMedia, saveMediaAI, setMediaImportant, renameMedia } from "../actions.js";
import { openDetail } from "../detail.js";
import { mediaSource, findSender } from "../mediainfo.js";
import { loadContacts } from "./contacts.js";
import { openHistory } from "./calls.js";
import { ensureKey, geminiVision, blobToB64, forgetKey } from "../ai.js";
import { promptBox } from "../util.js";
import { boostForAI, boostForPlayback } from "../audioboost.js";
import { playAudio, stopPlayer, currentTrack, isPlaying, onPlayerChange, consumeReveal } from "../player.js";

const PAGE = 30;
import { icon } from "../icons.js";
let S = null;
let playerUnsub = null;

// Title shown in the header "now playing" pill for a clip.
function playTitle(m) { const s = mediaSource(m); return s.icon + " " + (s.src === "Voice note" ? "Voice note" : "Audio") + " · " + s.app; }

// Start a clip in the background player (survives page changes); reflect it on the row.
async function playInBackground(m, row, btn, boost) {
  let src, fallback = null;
  if (boost) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = "…";
    try { const { blob, gain } = await boostForPlayback(await fileBlob(m)); src = URL.createObjectURL(blob); toast("Boosted ×" + gain.toFixed(1) + " louder"); }
    catch (e) { toast("Couldn't boost this clip"); btn.disabled = false; btn.innerHTML = old; return; }
    btn.disabled = false; btn.innerHTML = old;
  } else if (m.cldId) { src = cldMediaLow(m); fallback = cldMediaOrig(m); }
  else {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = "…";
    try { src = URL.createObjectURL(await blobFor(m)); } catch (e) { toast("Couldn't load this file"); btn.disabled = false; btn.innerHTML = old; return; }
    btn.disabled = false; btn.innerHTML = old;
  }
  playAudio({ dev: S.ctx.dev, id: m.id, title: playTitle(m) + (boost ? " · 🔊 louder" : "") }, src, fallback);
  reflectPlaying();
}

// Highlight the row that is currently playing (if it's this device and on screen).
function reflectPlaying() {
  if (!S || !S.el) return;
  S.el.querySelectorAll(".media-row.playing").forEach((r) => r.classList.remove("playing"));
  const cur = currentTrack();
  if (!cur || cur.dev !== S.ctx.dev) return;
  const row = S.el.querySelector('.media-row[data-id="' + (window.CSS && CSS.escape ? CSS.escape(cur.id) : cur.id) + '"]');
  if (row) row.classList.add("playing");
}

// After the list renders, if the parent arrived via the header pill, scroll the playing clip in.
function revealPlaying() {
  const cur = currentTrack();
  if (!cur || cur.dev !== S.ctx.dev) return;
  const row = S.el && S.el.querySelector('.media-row[data-id="' + (window.CSS && CSS.escape ? CSS.escape(cur.id) : cur.id) + '"]');
  if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
}

const effStatus = (m) => m.uploadStatus || (m.oversize ? "skipped_oversize" : ((m.chunks || 0) > 0 ? "uploaded" : "pending"));
const STATUS = {
  uploaded: ["Ready", "ok"], uploading: ["Uploading…", ""], retry: ["Retrying", "warn"], failed: ["Failed", "bad"],
  waiting_network: ["Waiting for network", "warn"], pending: ["Pending", ""], skipped_oversize: ["Too big — skipped", "warn"],
};

export async function mount(view, ctx) {
  S = { ctx, kind: "all", el: null, sel: null, q: "", date: { k: "all" }, range: null };
  S.el = h('<div><div class="page-h"><h2>Audio &amp; video</h2><span class="sp"></span>' +
    '<span class="chip on" data-k="all">All</span><span class="chip" data-k="calls">📞 Calls</span><span class="chip" data-k="audio">🎧 Audio</span><span class="chip" data-k="video">🎬 Video</span>' +
    '<button class="small" id="mdSelect">' + icon("select", 16) + 'Select</button><button class="small ghost" id="mdRefresh" title="Reload">' + icon("refresh", 16) + '</button></div>' +
    '<div class="filters"><input type="search" id="mdSearch" placeholder="Search file name or app"><div class="chips" id="mdDates"></div></div>' +
    '<div class="card" id="mdList">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-k]"); if (!c) return;
    S.kind = c.dataset.k; S.el.querySelectorAll("[data-k]").forEach((x) => x.classList.toggle("on", x === c)); render();
  };
  $("#mdSelect", S.el).onclick = () => { S.sel = S.sel ? null : new Set(); render(); };
  $("#mdRefresh", S.el).onclick = () => { [...ctx.cache.keys()].filter((k) => k.startsWith("media")).forEach((k) => ctx.cache.delete(k)); load(); };
  let t = null;
  $("#mdSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); render(); }, 200); };
  dateFilter($("#mdDates", S.el), S.date, (r) => { S.range = r; S.sel = S.sel && new Set(); load(); });
  S.who = new Map(); S.book = new Map();
  loadContacts(ctx).then((cs) => { cs.forEach((c) => c.displayName && S && S.book.set(c.displayName.trim().toLowerCase(), c)); if (S) paintWho(); }).catch(() => {});
  if (playerUnsub) playerUnsub();
  playerUnsub = onPlayerChange(() => reflectPlaying());
  await load();
  if (consumeReveal()) revealPlaying();
}

const key = () => "media:" + rangeKey(S.range);
async function load() {
  const box = $("#mdList", S.el), mine = S;
  if (!S.ctx.cache.get(key())) {
    box.innerHTML = loading();
    const st = { rows: [], cursor: null, more: false };
    try { await loadPage(st); } catch (e) { if (S === mine) box.innerHTML = errorBox(e); return; }
    S.ctx.cache.set(key(), st);
  }
  if (S === mine) render();
}

async function loadPage(st) {
  let q = S.range
    ? query(sub(S.ctx.dev, "media"), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(300))
    : query(sub(S.ctx.dev, "media"), orderBy("time", "desc"), limit(PAGE));
  if (st.cursor && !S.range) q = query(q, startAfter(st.cursor));
  const snap = await getDocs(q);
  st.rows = st.rows.concat(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  st.cursor = snap.docs[snap.docs.length - 1] || st.cursor;
  st.more = !S.range && snap.size === PAGE;
}

function render() {
  const st = S.ctx.cache.get(key()), box = $("#mdList", S.el);
  if (!st) return;
  $("#mdSelect", S.el).innerHTML = S.sel ? "Done" : icon("select", 16) + "Select";
  // One row per real file: the same file reached through two scanned folders was uploaded twice.
  const uniq = new Map();
  st.rows.forEach((m) => { const k = (m.fileName || m.id) + "|" + (m.sizeBytes || 0); const p = uniq.get(k);
    if (!p || (/^\d+$/.test(p.app || "") && !/^\d+$/.test(m.app || "")) || (!p.cldId && m.cldId)) uniq.set(k, m); });
  const rows = [...uniq.values()].filter((m) => (S.kind === "all" || (S.kind === "calls" ? m.source === "call" : S.kind === "video" ? m.kind === "video" : (m.kind !== "video" && m.source !== "call"))) &&
    (!S.q || [m.fileName, m.app, m.relativePath, mediaSource(m).app, mediaSource(m).src, m.aiTranscript, m.aiNotes, ...(whoText(m))].some((x) => String(x || "").toLowerCase().includes(S.q))));
  S.rows = rows;
  if (!rows.length) { box.innerHTML = empty("🎧", S.q ? "Nothing matches." : S.range ? "Nothing captured on this day." : "No voice notes or videos captured yet."); }
  else box.innerHTML = rows.map((m) => {
    const s = effStatus(m), [label, cls] = STATUS[s] || [s, ""], on = S.sel && S.sel.has(m.id), src = mediaSource(m);
    return '<div class="row media-row' + (on ? " sel" : "") + (S.sel ? " tap" : "") + '" data-id="' + esc(m.id) + '">' + (S.sel ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : "") +
      '<span class="media-pic" data-pic>' + '<span class="call-ic">' + src.icon + "</span></span>" +
      '<div class="grow"><div class="t1" data-who>' + esc(src.icon + " " + (m.kind === "video" ? "Video" : src.src === "Voice note" ? "Voice note" : "Audio") + " · " + src.app) + "</div>" +
      '<div class="t2">' + appEmoji(src.pkg) + " " + esc([src.app, src.src, fmtBytes(m.sizeBytes), m.aiTranscript ? "📝 transcribed" : ""].filter(Boolean).join(" · ")) + "</div>" +
      '<div class="t2" data-when>' + esc("Saved on phone " + fmtDateTime(m.mtime || m.time || 0)) + "</div>" +
      (m.lastError && s !== "uploaded" ? '<div class="t2" style="color:var(--bad)">' + esc(m.lastError) + "</div>" : "") +
      '<div class="t2 muted small">' + (m.important ? "⭐ " : "") + esc(m.label || m.fileName || "") + '</div><div class="player"></div></div>' +
      '<div class="r"><span class="badge ' + cls + '">' + esc(label) + "</span><br>" +
      (S.sel ? "" : s === "uploaded" ? '<button class="small" data-act="play" style="margin-top:6px">' + icon("play", 15) + 'Play</button> <button class="small ghost ic-btn" data-act="loud" title="Play louder (boost faint audio)">' + icon("volume", 16) + '</button> <button class="small ghost ic-btn" data-act="dl" title="Download">' + icon("download", 16) + '</button>' + (m.kind !== "video" ? ' <button class="small ghost" data-act="tr" title="Transcribe to text — free, on device">' + icon("text", 15) + 'Text</button> <button class="small ghost" data-act="tren" title="Translate to English — free, on device">' + icon("globe", 15) + 'English</button> <button class="small ghost" data-act="conv" title="Conversation + translate — separates speakers by voice, male/female, Telugu/English (Gemini)">' + icon("chat", 15) + 'AI</button>' : "") + ' <button class="small ghost ic-btn" data-act="share" title="Send / share">' + icon("send", 16) + '</button> <button class="small ghost ic-btn danger" data-act="del" title="Delete">' + icon("trash", 16) + '</button> <button class="small ghost ic-btn" data-act="info" title="Full details + who, where, when">' + icon("info", 16) + '</button>'
        : ["failed", "retry", "waiting_network"].includes(s) ? '<button class="small" data-act="retry" style="margin-top:6px">' + icon("refresh", 15) + 'Retry</button> <button class="small ghost ic-btn" data-act="info" title="Full details">' + icon("info", 16) + '</button>'
        : '<button class="small ghost ic-btn" data-act="info" style="margin-top:6px" title="Full details">' + icon("info", 16) + '</button>') +
      "</div></div>";
  }).join("");
  if (!S.sel) { rows.forEach((m) => { if (S.who.has(m.id)) paintRow(m); }); resolveWho(rows); }
  if (st.more) {
    const b = h('<button class="more">Load more</button>');
    b.onclick = async () => { b.disabled = true; try { await loadPage(st); } catch (e) {} render(); };
    box.appendChild(b);
  }
  reflectPlaying();
  box.onclick = async (e) => {
    const row = e.target.closest(".row[data-id]"); if (!row) return;
    const m = st.rows.find((x) => x.id === row.dataset.id);
    if (S.sel) { if (S.sel.has(m.id)) S.sel.delete(m.id); else S.sel.add(m.id); render(); return; }
    const btn = e.target.closest("[data-act]"); if (!btn) return;
    if (btn.dataset.act === "info") { openMedia(m); return; }
    if (btn.dataset.act === "retry") {
      try { await retryMedia(S.ctx.dev, m.id); m.uploadStatus = "pending"; toast("Retry queued — the phone re-uploads on its next scan"); render(); } catch (err) { toast(err.message); }
      return;
    }
    if (btn.dataset.act === "tr") { await transcribeRow(m, row, btn, "transcribe"); return; }
    if (btn.dataset.act === "tren") { await transcribeRow(m, row, btn, "translate"); return; }
    if (btn.dataset.act === "loud") { await playInBackground(m, row, btn, true); return; }
    if (btn.dataset.act === "conv") {
      const w = S.who.get(m.id) !== undefined ? S.who.get(m.id) : await findSender(S.ctx, m).catch(() => null);
      await runConversation(m, w, personOf(w), btn, $(".player", row), null); return;
    }
    if (btn.dataset.act === "share") { btn.disabled = true; try { await shareClip(m); } catch (err) { toast(err.message || "Couldn't share"); } btn.disabled = false; return; }
    if (btn.dataset.act === "del") { await deleteRow(m); return; }
    // Audio plays in the BACKGROUND player (header pill) so it keeps going across pages. Video plays
    // inline on this page (stop any background audio first, so they don't overlap).
    if (btn.dataset.act === "play" && m.kind !== "video") { await playInBackground(m, row, btn, false); return; }
    if (btn.dataset.act === "play") stopPlayer();
    // Cloudinary files: play the low-quality stream directly (no download), grab the original on ⤓.
    if (m.cldId) {
      if (btn.dataset.act === "dl") {
        const a = document.createElement("a"); a.href = cldMediaOrig(m); a.download = m.fileName || ("media." + (m.ext || "bin")); a.target = "_blank"; a.click();
      } else {
        const p = $(".player", row);
        p.innerHTML = m.kind === "video" ? '<video controls autoplay playsinline style="width:100%"></video>' : '<audio controls autoplay style="width:100%"></audio>';
        const el = p.firstElementChild;
        el.onerror = () => { el.onerror = null; el.src = cldMediaOrig(m); };   // live transform refused -> original
        el.src = cldMediaLow(m);
      }
      return;
    }
    // Legacy files: stitch the base64 Firestore chunks back into a Blob.
    btn.disabled = true; const t = btn.textContent; btn.textContent = "…";
    try {
      const blob = await blobFor(m), url = URL.createObjectURL(blob);
      if (btn.dataset.act === "dl") { const a = document.createElement("a"); a.href = url; a.download = m.fileName || ("media." + (m.ext || "bin")); a.click(); }
      else {
        const p = $(".player", row);
        p.innerHTML = m.kind === "video" ? '<video controls autoplay playsinline></video>' : '<audio controls autoplay style="width:100%"></audio>';
        p.firstElementChild.src = url;
      }
    } catch (err) { toast("Couldn't load this file"); }
    btn.disabled = false; btn.textContent = t;
  };
  paintBar(st);
}

function paintBar(st) {
  if (!S.sel) { removeSelectBar(S.el); return; }
  const n = S.sel.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: async (a) => {
      if (a === "all") { const allOn = S.rows.every((m) => S.sel.has(m.id)); S.rows.forEach((m) => allOn ? S.sel.delete(m.id) : S.sel.add(m.id)); render(); return; }
      const picked = S.rows.filter((m) => S.sel.has(m.id)), imp = picked.filter((m) => m.important).length;
      if (!(await confirmBox({ title: "Delete " + (picked.length - imp) + " file" + (picked.length - imp === 1 ? "" : "s") + "?", message: "They go to the recycle bin (restorable for 7 days). The originals stay on the phone." + (imp ? " " + imp + " marked ⭐ will be kept." : ""), okText: "Delete" }))) return;
      busy(true, "Deleting…");
      try {
        const r = await binMedia(S.ctx.dev, picked);
        const ids = picked.filter((m) => !m.important).map((m) => m.id);
        [...S.ctx.cache.keys()].filter((k) => k.startsWith("media")).forEach((k) => { const c = S.ctx.cache.get(k); c.rows = c.rows.filter((m) => !ids.includes(m.id)); });
        toast("Moved " + r.deleted + " to the recycle bin" + (r.kept ? " · " + r.kept + " ⭐ kept" : ""));
      } catch (e) { toast("Delete failed: " + e.message); }
      finally { busy(false); }
      S.sel = null; render();
    },
  });
}

// ---------- who sent it / where it came from ----------
function whoText(m) { const w = S && S.who && S.who.get(m.id); return w ? [w.conv, w.sender, w.caption] : []; }
function headline(m, w) {
  const src = mediaSource(m), what = m.kind === "video" ? "Video" : src.src === "Voice note" ? "Voice note" : "Audio";
  if (m.source === "call") { const who = (w && w.conv) || src.callWith; return "📞 Call recording" + (who ? " · " + who : "") + (w && w.callType ? " (" + w.callType + ")" : "") + (m.durationSec ? " · " + Math.round(m.durationSec / 60) + " min" : ""); }
  if (m.source === "live") return "🎙️ Live microphone clip" + (m.durationSec ? " · " + m.durationSec + " s" : "");
  if (src.src === "Status update") return src.icon + " " + src.app + " Status " + what.toLowerCase() + " the child viewed (poster not identified — see “What was on screen”)";
  if (w && (w.sender === "You" || src.dir === "out")) return "📤 " + what + " the child sent" + (w.conv ? " to " + w.conv : "") + (w.likely ? " (likely)" : "");
  if (w && w.sender) return "📥 " + what + " from " + w.sender + (w.group && w.conv && w.conv !== w.sender ? " in " + w.conv : "") + (w.likely ? " (likely)" : "");
  if (w && w.conv) return src.icon + " " + what + " · chat with " + w.conv + " (likely)";
  if (src.dir === "out") return "📤 " + what + " the child sent";
  if (src.dir === "self") return src.icon + " " + src.src;
  return src.icon + " " + what + " · " + src.app;
}
function personOf(w) { const n = w && (w.sender && w.sender !== "You" ? w.sender : w.conv); return n ? S.book.get(String(n).trim().toLowerCase()) || { displayName: n } : null; }

/** Look up the sender for the visible rows (4 at a time, cached), then paint them in. */
async function resolveWho(rows) {
  const todo = rows.filter((m) => !S.who.has(m.id)).slice(0, 60), mine = S;
  let i = 0;
  const worker = async () => { while (i < todo.length && S === mine) { const m = todo[i++]; S.who.set(m.id, await findSender(S.ctx, m).catch(() => null)); paintRow(m); } };
  await Promise.all([worker(), worker(), worker(), worker()]);
}
function paintWho() { (S.rows || []).forEach(paintRow); }
function paintRow(m) {
  if (!S) return;
  const row = S.el.querySelector('.media-row[data-id="' + CSS.escape(m.id) + '"]'); if (!row) return;
  const w = S.who.get(m.id), p = personOf(w);
  $("[data-who]", row).textContent = headline(m, w);
  const when = ["Saved on phone " + fmtDateTime(m.mtime || m.time || 0)];
  if (w && w.msgTime) when.unshift((w.how === "call" ? "Call " : w.how === "notification" ? "Message " : "Seen in chat ") + fmtDateTime(w.msgTime));
  if (w && w.caption) when.push("“" + w.caption.slice(0, 60) + "”");
  $("[data-when]", row).textContent = when.join(" · ");
  if (p) $("[data-pic]", row).innerHTML = avatarImg(contactPhotoSrc(p), p.displayName || "?", 40);
}

// ---------- full details + AI ----------
async function fileBlob(m) {
  if (!m.cldId) return blobFor(m);
  if (m._blob) return m._blob;
  const r = await fetch(cldMediaOrig(m)); if (!r.ok) throw new Error("Couldn't download the file (" + r.status + ")");
  const b = await r.blob(); m._blob = new Blob([b], { type: m.mime || b.type || (m.kind === "video" ? "video/mp4" : "audio/ogg") });
  return m._blob;
}

async function openMedia(m) {
  const src = mediaSource(m);
  const { el, close } = sheet(src.icon + " " + (m.label || m.fileName || "File"), loading("Finding who sent it…"));
  const w = S.who.get(m.id) !== undefined ? S.who.get(m.id) : await findSender(S.ctx, m).catch(() => null);
  if (!S) return;
  const p = personOf(w);
  const row = (k, v) => (v ? "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>" : "");
  el.innerHTML =
    '<div class="profile-card" style="margin-bottom:8px">' + (p ? avatarImg(contactPhotoSrc(p), p.displayName, 64) : '<span class="call-ic" style="font-size:34px">' + src.icon + "</span>") +
    '<div class="grow"><div class="profile-name" style="font-size:17px">' + esc(headline(m, w)) + '</div><div class="muted small">' + appEmoji(src.pkg) + " " + esc(src.app + " · " + src.src) + "</div>" +
    (p && p.numbers ? '<div class="small">' + esc((p.numbers || []).join(" · ")) + "</div>" : "") + "</div></div>" +
    '<div class="mplayer"></div>' +
    '<dl class="kv">' +
    row("From", w && w.sender && w.sender !== "You" ? esc(w.sender) : src.dir === "out" ? "The child (sent)" : src.dir === "self" ? "Made on this phone" : "") +
    row("Chat", w && w.conv ? esc(w.conv) + (w.group ? " (group)" : "") + (w.likely ? ' <span class="muted small">likely — matched by time</span>' : "") : "") +
    row("Caption", w && w.caption ? esc(w.caption) : "") +
    row("Message time", w && w.msgTime ? esc(fmtDateTime(w.msgTime)) + ' <span class="muted small">' + (w.how === "notification" ? "from the chat notification" : "chat open on screen") + "</span>" : "") +
    row("Saved on phone", esc(fmtDateTime(m.mtime || m.time || 0)) + ' <span class="muted small">(' + esc(timeAgo(m.mtime || m.time || 0)) + ")</span>") +
    row("Date in file name", src.nameDate ? esc(new Date(src.nameDate).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })) + (src.fileNo != null ? ' <span class="muted small">file #' + src.fileNo + " of that day</span>" : "") : "") +
    row("Uploaded", m.completedAt ? esc(fmtDateTime(m.completedAt)) : "") +
    row("Length", '<span data-dur>…</span>') + (m.kind === "video" ? row("Resolution", '<span data-res>…</span>') : "") +
    row("Size", esc(fmtBytes(m.sizeBytes))) + row("Folder", '<span class="small">' + esc(src.folder || "—") + "</span>") + row("File", '<span class="small">' + esc(m.fileName || "") + "</span>") +
    row("Upload", esc(effStatus(m)) + (m.storage ? " · " + esc(m.storage) : "")) + "</dl>" +
    '<div class="row-btns">' +
    '<button class="small" data-mx="rename">' + icon("edit", 15) + ' Rename</button>' +
    '<button class="small" data-mx="star">' + (m.important ? icon("star", 15) + " Important" : "☆ Mark important") + "</button>" +
    (effStatus(m) === "uploaded" ? '<button class="small" data-mx="loud">' + icon("volume", 15) + ' Louder</button><button class="small" data-mx="dl">' + icon("download", 15) + ' Download</button><button class="small" data-mx="share">' + icon("send", 15) + ' Send</button>' : "") +
    (p ? '<button class="small" data-mx="profile">' + icon("users", 15) + ' Profile &amp; history</button>' : "") + (w && w.conv ? '<button class="small" data-mx="chat">' + icon("chat", 15) + ' Open chat</button>' : "") +
    '<button class="small" data-mx="screen">' + icon("image", 15) + ' What was on screen</button></div>' +
    '<div class="card ai-box"><h3 style="margin-top:0">🤖 AI</h3><div class="row-btns">' +
    (m.kind !== "video" ? '<button class="small primary" data-mx="conv">' + icon("chat", 15) + ' Conversation + translate (AI)</button>' : '<button class="small primary" data-mx="gem">✨ Describe video + speech (Gemini)</button>') +
    '<button class="small" data-mx="tr">' + icon("text", 15) + ' Transcribe (on device)</button><button class="small ghost" data-mx="tren">' + icon("globe", 15) + ' Translate (on device)</button>' +
    (m.kind !== "video" ? '<button class="small ghost" data-mx="gem">✨ Notes + summary</button>' : "") + "</div>" +
    '<div class="muted small">💬 Conversation separates each speaker (the child vs the other person, in colour), shows what they said in the original language and in English, and boosts faint audio first — best for Telugu/English calls. On-device options are free and private; Gemini (💬 / ✨) sends the audio to Google.</div>' +
    '<div data-ai>' + (m.aiConv ? convHtml(JSON.parse(m.aiConv), m) : "") + (m.aiTranscript ? '<h4>📝 Transcript</h4><div class="ai-text">' + esc(m.aiTranscript) + "</div>" : "") + (m.aiNotes ? '<h4>✨ AI notes</h4><div class="ai-text">' + esc(m.aiNotes) + "</div>" : "") + "</div></div>";
  // Player (+ length / resolution from the file's own metadata).
  if (effStatus(m) === "uploaded") {
    const pl = $(".mplayer", el);
    pl.innerHTML = m.kind === "video" ? '<video controls playsinline preload="metadata" style="width:100%;max-height:60vh;border-radius:10px"></video>' : '<audio controls preload="metadata" style="width:100%"></audio>';
    const v = pl.firstElementChild;
    v.addEventListener("play", () => stopPlayer());   // don't overlap the header background player
    v.onloadedmetadata = () => { const d = v.duration; const dd = $("[data-dur]", el); if (dd && isFinite(d)) dd.textContent = Math.floor(d / 60) + ":" + String(Math.round(d % 60)).padStart(2, "0") + " min";
      const rs = $("[data-res]", el); if (rs && v.videoWidth) rs.textContent = v.videoWidth + " × " + v.videoHeight; };
    if (m.cldId) v.src = cldMediaOrig(m); else blobFor(m).then((b) => { v.src = URL.createObjectURL(b); }).catch(() => {});
  } else { const dd = $("[data-dur]", el); if (dd) dd.textContent = "—"; }
  const ai = $("[data-ai]", el);
  el.onclick = async (e) => {
    const b = e.target.closest("[data-mx]"); if (!b) return;
    const x = b.dataset.mx;
    if (x === "profile") { close(); openHistory(S.ctx, { name: p.displayName, number: (p.numbers || [])[0] }); return; }
    if (x === "chat") { S.ctx.cache.set("chatSearch", w.conv); close(); S.ctx.go("chats"); return; }
    if (x === "screen") { openDetail(S.ctx, { kind: "media", time: m.mtime || m.time, app: src.app, pkg: src.pkg, mediaKind: m.kind, fileName: m.fileName, sizeBytes: m.sizeBytes, id: m.id, cldId: m.cldId, conv: w && w.conv, resolveBlob: () => blobFor(m) }); return; }
    if (x === "rename") {
      const v = await promptBox({ title: "Rename this clip", value: m.label || "", hint: "A name just for the dashboard; the original file keeps its name.", okText: "Save" });
      if (v === null) return;
      try { await renameMedia(S.ctx.dev, m.id, v.trim()); m.label = v.trim(); toast("Renamed"); const h = el.closest(".sheet").querySelector("h3"); } catch (e) { toast(e.message); }
      return;
    }
    if (x === "star") { try { const nv = !m.important; await setMediaImportant(S.ctx.dev, m.id, nv); m.important = nv; b.textContent = nv ? "⭐ Important" : "☆ Mark important"; toast(nv ? "Marked important (protected from delete)" : "Unmarked"); } catch (e) { toast(e.message); } return; }
    if (x === "dl") { try { const blob = await fileBlob(m); const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = clipName(m); a.click(); } catch (e) { toast("Couldn't download"); } return; }
    if (x === "share") { b.disabled = true; try { await shareClip(m); } catch (e) { toast(e.message || "Couldn't share"); } b.disabled = false; return; }
    if (x === "loud") {
      b.disabled = true; const o = b.textContent; b.textContent = "Boosting…";
      try { const blob = await fileBlob(m); const { blob: loud, gain } = await boostForPlayback(blob); const pl = $(".mplayer", el); pl.innerHTML = '<audio controls autoplay style="width:100%"></audio>'; pl.firstElementChild.src = URL.createObjectURL(loud); toast("Boosted ×" + gain.toFixed(1) + " louder"); }
      catch (e) { toast("Couldn't boost this file"); }
      b.disabled = false; b.textContent = o; return;
    }
    if (x === "conv") { await runConversation(m, w, p, b, ai, el); return; }
    b.disabled = true; const old = b.textContent;
    const status = (t) => { b.textContent = t; };
    try {
      const blob = await fileBlob(m);
      if (x === "tr" || x === "tren") {
        const { transcribe } = await import("../transcribe.js");
        const r = await transcribe(blob, { task: x === "tren" ? "translate" : "transcribe", onStatus: status });
        const text = (x === "tren" ? "[English] " : "") + (r.text || "(no speech found)");
        m.aiTranscript = text; saveMediaAI(S.ctx.dev, m.id, { aiTranscript: text });
        ai.innerHTML = '<h4>📝 ' + (x === "tren" ? "English translation" : "Transcript") + ' <span class="muted small">on-device · ' + Math.round(r.seconds) + ' s</span></h4><div class="ai-text">' +
          (r.chunks.length ? r.chunks.map((c) => '<div><span class="muted small">' + (c.timestamp && c.timestamp[0] != null ? Math.floor(c.timestamp[0] / 60) + ":" + String(Math.floor(c.timestamp[0] % 60)).padStart(2, "0") : "") + "</span> " + esc(c.text) + "</div>").join("") : esc(r.text || "(no speech found)")) + "</div>" + ai.innerHTML.replace(/<h4>📝[\s\S]*?<\/div>/, "");
      } else {
        if (blob.size > 18 * 1048576) throw new Error("Gemini accepts files up to ~18 MB this way; this one is " + fmtBytes(blob.size) + ". Use on-device transcription instead.");
        const key = await ensureKey("This sends this " + (m.kind === "video" ? "video" : "audio") + " file to Google's free AI (Gemini) to transcribe and describe it. Get a free key at aistudio.google.com.");
        if (!key) throw new Error("No AI key");
        status("Sending to Gemini…");
        const prompt = (m.kind === "video"
          ? "This is a video from a child's phone (" + src.app + ", " + src.src + (w && w.conv ? ", chat: " + w.conv : "") + "). Describe what happens in it scene by scene, any people, places, on-screen text, and transcribe any speech in its original language with an English translation. "
          : "This is an audio file / voice note from a child's phone (" + src.app + ", " + src.src + (w && w.conv ? ", chat: " + w.conv : "") + "). Transcribe it exactly in its original language (e.g. Telugu, Hindi, English), then give an English translation, the speakers if distinguishable, and a 2-line summary. ") +
          "Finally add a line 'Worth a look:' noting anything a parent should know (bullying, adult content, strangers, scams, self-harm, violence) or 'nothing concerning'. Use plain text, short headings. Never invent anything that isn't in the file.";
        const out = await geminiVision(key, prompt, [await blobToB64(blob)]);
        m.aiNotes = out; saveMediaAI(S.ctx.dev, m.id, { aiNotes: out });
        ai.innerHTML = '<h4>✨ AI notes <span class="muted small">Gemini</span></h4><div class="ai-text">' + esc(out || "The AI returned nothing.") + "</div>" +
          '<div class="muted small"><a href="#" data-forget>Forget AI key</a></div>' + (m.aiTranscript ? '<h4>📝 Transcript</h4><div class="ai-text">' + esc(m.aiTranscript) + "</div>" : "");
        const fg = ai.querySelector("[data-forget]"); if (fg) fg.onclick = (ev) => { ev.preventDefault(); forgetKey(); toast("AI key forgotten"); };
      }
    } catch (err) { toast(err.message || String(err)); }
    b.disabled = false; b.textContent = old;
  };
}

const clipName = (m) => (m.label ? m.label.replace(/[^\w .-]+/g, "_") + "." + (m.ext || "m4a") : (m.fileName || "clip." + (m.ext || "m4a")));

/** Share the file to WhatsApp / email / etc via the browser's share sheet; falls back to download. */
async function shareClip(m) {
  const blob = await fileBlob(m);
  const file = new File([blob], clipName(m), { type: blob.type || m.mime || "audio/mp4" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: clipName(m) }); return; }
  if (m.cldId) { try { await navigator.clipboard.writeText(cldMediaOrig(m)); toast("This device can't open a share sheet — link copied instead"); return; } catch (e) {} }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = clipName(m); a.click();
  toast("This device can't share directly — downloaded instead, attach it yourself");
}

// ---- AI conversation (diarize + translate, shown as a coloured chat) ----
const SPK_COLORS = ["#2f855a", "#2b6cb0", "#b7791f", "#805ad5", "#c53030"];

/** Find a synced contact by a name the AI heard (exact, then first-name / substring). */
function contactByName(name) {
  if (!name || !S || !S.book) return null;
  const k = String(name).trim().toLowerCase();
  if (!k) return null;
  if (S.book.has(k)) return S.book.get(k);
  for (const [dn, c] of S.book) { if (dn === k || dn.startsWith(k + " ") || dn.split(/\s+/).includes(k)) return c; }
  return null;
}

/** Resolve each speaker label → { display, gender, known, number, isChild }, using the
 *  name the AI heard, the contact book, and the call's number as fallbacks. */
function resolveSpeakers(turns, m) {
  const w = S && S.who && S.who.get(m.id);
  const childName = (S && S.ctx && S.ctx.devName) || "Child";
  const otherKnown = w && (w.sender && w.sender !== "You" ? w.sender : w.conv) || "";
  const callNum = m.callWith || "";
  const labels = [...new Set(turns.map((t) => t.who))];
  const childLabel = labels.find((n) => n === childName) || labels.find((n) => /child|owner|\byou\b/i.test(n));
  const map = {};
  labels.forEach((label) => {
    const gender = (turns.find((x) => x.who === label && x.gender) || {}).gender || "";
    const detected = (turns.find((x) => x.who === label && x.name) || {}).name || "";
    const isChild = label === childLabel;
    let display = label, known = false, number = "";
    if (isChild) { display = childName; }
    else {
      let c = detected ? contactByName(detected) : null;
      if (!c && otherKnown) c = contactByName(otherKnown);
      if (c) { display = c.displayName; known = true; number = (c.numbers || [])[0] || ""; }
      else if (detected) { display = detected; }
      else if (otherKnown && !/^\+?[\d ()-]+$/.test(otherKnown)) { display = otherKnown; }
      else if (callNum) { display = callNum; number = callNum; }
      // On a 2-party call the "other" speaker is the person at the dialled number.
      if (!number && callNum && labels.length <= 2) number = callNum;
    }
    map[label] = { display, gender, known, number, isChild };
  });
  return map;
}

const genderIcon = (g) => g === "male" ? icon("male", 14, "spk-gender") : g === "female" ? icon("female", 14, "spk-gender") : icon("person", 14, "spk-gender");

function convHtml(turns, m) {
  if (!turns || !turns.length) return '<div class="muted small">No conversation could be made out.</div>';
  const spk = resolveSpeakers(turns, m);
  const labels = [...new Set(turns.map((t) => t.who))];
  const colOf = (label) => SPK_COLORS[labels.indexOf(label) % SPK_COLORS.length];
  const legendName = (label) => { const s = spk[label]; return genderIcon(s.gender) + esc(s.display) +
    (s.known ? '<span class="spk-known">📇 contact</span>' : (s.number && s.number !== s.display ? ' <span class="muted small">' + esc(s.number) + "</span>" : "")); };
  return '<h4>💬 Conversation <span class="muted small">AI · voices separated (male/female) · can misread faint audio</span></h4>' +
    '<div class="legend">' + labels.map((n) => '<span class="lg"><span class="dot2" style="background:' + colOf(n) + '"></span>' + legendName(n) + "</span>").join("") + "</div>" +
    '<div class="conv-ai">' + turns.map((t) => { const s = spk[t.who] || {}; const out = s.isChild; const col = colOf(t.who);
      return '<div class="msg ' + (out ? "out" : "") + '" style="border-left:3px solid ' + col + '">' +
        '<div class="who" style="color:' + col + '">' + genderIcon(s.gender) + "<span>" + esc(s.display || t.who) + "</span></div>" + esc(t.orig || "") +
        (t.en && t.en !== t.orig ? '<div class="muted small tr">🌐 ' + esc(t.en) + "</div>" : "") + "</div>"; }).join("") + "</div>";
}

const normGender = (g) => { g = String(g || "").toLowerCase(); return g.startsWith("m") ? "male" : (g.startsWith("f") || g.startsWith("w")) ? "female" : ""; };
const cleanName = (n) => { n = String(n || "").trim(); return (!n || n === "?" || /^(unknown|unclear|n\/?a|none|not sure)$/i.test(n)) ? "" : n; };

/** Parse Gemini's "WHO<TAB>label<TAB>GENDER<TAB>m/f<TAB>NAME<TAB>name<TAB>ORIG<TAB>text<TAB>EN<TAB>english" lines. */
function parseConv(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const l = line.trim(); if (!l || /^(speaker|turn)s?:/i.test(l)) continue;
    const parts = l.split("\t").map((x) => x.trim());
    const idx = {}; for (let i = 0; i < parts.length - 1; i++) { const k = parts[i].toUpperCase(); if (["WHO", "GENDER", "NAME", "ORIG", "EN"].includes(k)) idx[k] = parts[i + 1]; }
    if (idx.WHO || idx.ORIG) out.push({ who: idx.WHO || "Speaker", gender: normGender(idx.GENDER), name: cleanName(idx.NAME), orig: idx.ORIG || "", en: idx.EN || "" });
    else { const m2 = l.match(/^([^:：]{1,30})[:：]\s*(.+)$/); if (m2) out.push({ who: m2[1].trim(), gender: "", name: "", orig: m2[2].trim(), en: "" }); }
  }
  return out;
}

async function runConversation(m, w, person, btn, ai, el) {
  btn.disabled = true; const o = btn.textContent;
  const set = (t) => { btn.textContent = t; };
  try {
    const key = await ensureKey("This sends this call/audio to Google's free AI (Gemini) to separate the speakers and translate (incl. Telugu). The audio goes to Google.");
    if (!key) { btn.disabled = false; btn.textContent = o; return; }
    set("Boosting faint audio…");
    const raw = await fileBlob(m);
    const { blob, boosted } = await boostForAI(raw);
    set("Listening + translating…");
    const other = (w && (w.sender && w.sender !== "You" ? w.sender : w.conv)) || (person && person.displayName) || "Other person";
    const childName = S.ctx.devName || "Child";
    const prompt = "This is a phone " + (m.source === "call" ? "CALL recording" : "audio clip") + " from a child's phone." +
      (m.source === "call" ? " One speaker is the phone's owner — label them \"" + childName + "\". The other caller is \"" + other + "\"." : "") +
      " Separate the speakers by their VOICE and TRANSCRIBE every turn. Some voices may be very faint or low (an earpiece call, or someone far from the mic) — listen very carefully and still transcribe the quiet/weak voice as best you can; only mark a part [unclear] if truly inaudible, and never invent words." +
      " For EACH speaker decide their GENDER from the voice: 'male' or 'female' (use 'unknown' only if you truly cannot tell)." +
      " Also listen for any NAME a speaker is called by the other (e.g. \"Hi Ravi\", \"cheppu Ananya\", \"Anna\", \"Amma\", \"bro\") — if you hear the OTHER person's real name, put it in the NAME field; otherwise put ?." +
      " The speakers usually mix Telugu and English in the same sentence (code-switching, 'Tenglish'), and Telugu may be spoken or written in English letters — transcribe EXACTLY as spoken, keeping that mix, in the ORIG field; put a full natural English translation in the EN field. For EACH turn output ONE line in EXACTLY this tab-separated form, nothing else:\n" +
      "WHO<TAB>speaker label<TAB>GENDER<TAB>male or female<TAB>NAME<TAB>the person's name if you heard it else ?<TAB>ORIG<TAB>what they said in the original language<TAB>EN<TAB>English translation\n" +
      "Use \"" + childName + "\" and \"" + other + "\" as the speaker labels; if a third voice appears use \"Speaker 3\". Keep the same GENDER and NAME for every turn of the same speaker. Output only these lines, in time order.";
    const text = await geminiVision(key, prompt, [await blobToB64(blob)]);
    const turns = parseConv(text);
    if (!turns.length) { ai.innerHTML = '<div class="ai-text">' + esc(text || "The AI could not make out a conversation.") + "</div>" + ai.innerHTML; btn.disabled = false; btn.textContent = o; return; }
    m.aiConv = JSON.stringify(turns); saveMediaAI(S.ctx.dev, m.id, { aiConv: m.aiConv });
    ai.innerHTML = convHtml(turns, m) + '<div class="muted small">' + (boosted ? "Faint audio was boosted before transcription. " : "") + '<a href="#" data-forget>Forget AI key</a></div>' + (m.aiTranscript ? "" : "");
    const fg = ai.querySelector("[data-forget]"); if (fg) fg.onclick = (ev) => { ev.preventDefault(); forgetKey(); toast("AI key forgotten"); };
  } catch (e) { toast(e.message || String(e)); }
  btn.disabled = false; btn.textContent = o;
}

/** Files are stored as base64 chunks in media/{id}/parts - stitch them back into one Blob. */
async function blobFor(m) {
  if (m._blob) return m._blob;
  const snap = await getDocs(query(sub(S.ctx.dev, "media/" + m.id + "/parts"), orderBy("i")));
  const bufs = snap.docs.map((d) => d.data().b64).filter(Boolean).map(b64ToBytes);
  const total = bufs.reduce((a, b) => a + b.length, 0), all = new Uint8Array(total);
  let off = 0; bufs.forEach((b) => { all.set(b, off); off += b.length; });
  m._blob = new Blob([all], { type: m.mime || (m.kind === "video" ? "video/mp4" : "audio/ogg") });
  return m._blob;
}

// One-tap transcription straight from a row: boost faint audio first (helps earpiece calls), run the
// free on-device Whisper model, show the text inline and remember it (so the row shows "📝 transcribed"
// and the ℹ️ panel keeps it). Reuses the same engines as the ℹ️ panel — no duplicate logic.
// Delete one clip straight from its row (recycle bin, restorable 7 days).
async function deleteRow(m) {
  if (!(await confirmBox({ title: "Delete this clip?", message: "It goes to the recycle bin (restorable for 7 days). The original stays on the phone." + (m.important ? " This clip is ⭐ important and is kept unless you unmark it." : ""), okText: "Delete" }))) return;
  busy(true, "Deleting…");
  try {
    const r = await binMedia(S.ctx.dev, [m]);
    if (r.deleted) {
      [...S.ctx.cache.keys()].filter((k) => k.startsWith("media")).forEach((k) => { const c = S.ctx.cache.get(k); if (c && c.rows) c.rows = c.rows.filter((x) => x.id !== m.id); });
      toast("Moved to the recycle bin");
    } else toast("Kept — ⭐ important clips aren't deleted (unmark it first)");
  } catch (e) { toast("Delete failed: " + e.message); }
  finally { busy(false); }
  render();
}

async function transcribeRow(m, row, btn, task) {
  const translate = task === "translate";
  const out = $(".player", row);
  btn.disabled = true; const o = btn.textContent; btn.textContent = translate ? "🌐…" : "📝…";
  const set = (t) => { out.innerHTML = '<div class="muted small"><span class="spin"></span> ' + esc(t) + "</div>"; };
  try {
    set("Preparing audio…");
    const raw = await fileBlob(m);
    const { blob } = await boostForAI(raw).catch(() => ({ blob: raw }));   // lift faint earpiece audio first
    const { transcribe } = await import("../transcribe.js");
    const r = await transcribe(blob, { task, onStatus: set });
    const text = r.text && r.text.trim() ? r.text.trim() : "(no speech found)";
    const stored = (translate ? "[English] " : "") + text;
    m.aiTranscript = stored;
    try { await saveMediaAI(S.ctx.dev, m.id, { aiTranscript: stored }); } catch (e) {}
    out.innerHTML = '<div class="ai-text">' + (translate ? "🌐 " : "📝 ") + esc(text) +
      ' <span class="muted small">· on-device' + (translate ? " · English" : "") + " · " + Math.round(r.seconds || 0) + ' s</span></div>';
  } catch (e) { toast(e.message || "Couldn't process this clip"); out.innerHTML = ""; }
  btn.disabled = false; btn.textContent = o;
}

export function unmount() { if (playerUnsub) { playerUnsub(); playerUnsub = null; } document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

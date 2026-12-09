import { sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, fmtDateTime, fmtBytes, b64ToBytes, cldMediaLow, cldMediaOrig, loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, dateFilter, rangeKey } from "../util.js";
import { retryMedia, deleteMedia } from "../actions.js";
import { openDetail } from "../detail.js";

const PAGE = 30;
import { icon } from "../icons.js";
let S = null;

const effStatus = (m) => m.uploadStatus || (m.oversize ? "skipped_oversize" : ((m.chunks || 0) > 0 ? "uploaded" : "pending"));
const STATUS = {
  uploaded: ["Ready", "ok"], uploading: ["Uploading…", ""], retry: ["Retrying", "warn"], failed: ["Failed", "bad"],
  waiting_network: ["Waiting for network", "warn"], pending: ["Pending", ""], skipped_oversize: ["Too big — skipped", "warn"],
};

export async function mount(view, ctx) {
  S = { ctx, kind: "all", el: null, sel: null, q: "", date: { k: "all" }, range: null };
  S.el = h('<div><div class="page-h"><h2>Audio &amp; video</h2><span class="sp"></span>' +
    '<span class="chip on" data-k="all">All</span><span class="chip" data-k="audio">🎧 Audio</span><span class="chip" data-k="video">🎬 Video</span>' +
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
  load();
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
  const rows = st.rows.filter((m) => (S.kind === "all" || (S.kind === "video" ? m.kind === "video" : m.kind !== "video")) &&
    (!S.q || [m.fileName, m.app, m.relativePath].some((x) => String(x || "").toLowerCase().includes(S.q))));
  S.rows = rows;
  if (!rows.length) { box.innerHTML = empty("🎧", S.q ? "Nothing matches." : S.range ? "Nothing captured on this day." : "No voice notes or videos captured yet."); }
  else box.innerHTML = rows.map((m) => {
    const s = effStatus(m), [label, cls] = STATUS[s] || [s, ""], on = S.sel && S.sel.has(m.id);
    return '<div class="row' + (on ? " sel" : "") + (S.sel ? " tap" : "") + '" data-id="' + esc(m.id) + '">' + (S.sel ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : "") +
      '<span class="call-ic">' + (m.kind === "video" ? "🎬" : "🎧") + "</span>" +
      '<div class="grow"><div class="t1">' + esc(m.fileName || m.id) + "</div>" +
      '<div class="t2">' + esc([m.app, fmtBytes(m.sizeBytes), fmtDateTime(m.time || 0)].filter(Boolean).join(" · ")) + "</div>" +
      (m.lastError && s !== "uploaded" ? '<div class="t2" style="color:var(--bad)">' + esc(m.lastError) + "</div>" : "") +
      '<div class="player"></div></div>' +
      '<div class="r"><span class="badge ' + cls + '">' + esc(label) + "</span><br>" +
      (S.sel ? "" : s === "uploaded" ? '<button class="small" data-act="play" style="margin-top:6px">▶ Play</button> <button class="small ghost" data-act="dl">⤓</button> <button class="small ghost" data-act="info" title="Full details">ℹ️</button>'
        : ["failed", "retry", "waiting_network"].includes(s) ? '<button class="small" data-act="retry" style="margin-top:6px">🔁 Retry</button> <button class="small ghost" data-act="info" title="Full details">ℹ️</button>'
        : '<button class="small ghost" data-act="info" style="margin-top:6px" title="Full details">ℹ️</button>') +
      "</div></div>";
  }).join("");
  if (st.more) {
    const b = h('<button class="more">Load more</button>');
    b.onclick = async () => { b.disabled = true; try { await loadPage(st); } catch (e) {} render(); };
    box.appendChild(b);
  }
  box.onclick = async (e) => {
    const row = e.target.closest(".row[data-id]"); if (!row) return;
    const m = st.rows.find((x) => x.id === row.dataset.id);
    if (S.sel) { if (S.sel.has(m.id)) S.sel.delete(m.id); else S.sel.add(m.id); render(); return; }
    const btn = e.target.closest("[data-act]"); if (!btn) return;
    if (btn.dataset.act === "info") {
      openDetail(S.ctx, { kind: "media", time: m.time, app: m.app, mediaKind: m.kind, fileName: m.fileName,
        sizeBytes: m.sizeBytes, category: m.category, id: m.id, cldId: m.cldId, resolveBlob: () => blobFor(m) });
      return;
    }
    if (btn.dataset.act === "retry") {
      try { await retryMedia(S.ctx.dev, m.id); m.uploadStatus = "pending"; toast("Retry queued — the phone re-uploads on its next scan"); render(); } catch (err) { toast(err.message); }
      return;
    }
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
      if (!(await confirmBox({ title: "Delete " + n + " file" + (n === 1 ? "" : "s") + "?", message: "They're removed from Family Safety for good. The originals stay on the phone.", okText: "Delete" }))) return;
      const ids = [...S.sel];
      try { for (const id of ids) await deleteMedia(S.ctx.dev, id); toast("Deleted " + ids.length); } catch (e) { toast("Delete failed: " + e.message); }
      [...S.ctx.cache.keys()].filter((k) => k.startsWith("media")).forEach((k) => { const c = S.ctx.cache.get(k); c.rows = c.rows.filter((m) => !ids.includes(m.id)); });
      S.sel = null; render();
    },
  });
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

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

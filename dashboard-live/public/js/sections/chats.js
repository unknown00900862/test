import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, avatar, appEmoji, fmtTime, fmtDay, dayKey, notifConv, isNotifNoise, isOutgoing, APP_NAMES, CHAT_PKGS,
  loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, dateFilter, rangeKey, imageLightbox } from "../util.js";
import { loadChatFlags, setChatImportant, deleteChats } from "../actions.js";
import { openDetail } from "../detail.js";

const CHUNK = 400;
import { icon } from "../icons.js";
let S = null;

export async function mount(view, ctx) {
  S = { ctx, mode: "chats", q: "", app: "", open: null, sel: null, el: null, flags: new Set(), date: { k: "all" }, range: null };
  S.el = h('<div><div class="page-h"><h2>Chats</h2><span class="sp"></span>' +
    '<span class="chip on" data-mode="chats">💬 Chats</span><span class="chip" data-mode="other">🔔 Other</span>' +
    '<button class="small" id="chSelect">' + icon("select", 16) + 'Select</button><button class="small ghost" id="chRefresh" title="Reload">' + icon("refresh", 16) + '</button></div>' +
    '<div class="filters"><input type="search" id="chSearch" placeholder="Search names or messages">' +
    '<div class="chips" id="chDates"></div><div class="chips" id="chApps"></div></div>' +
    '<div id="chBody">' + loading("Loading messages…") + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  dateFilter($("#chDates", S.el), S.date, async (r) => {
    S.range = r; S.open = null; S.sel = null;
    $("#chBody", S.el).innerHTML = loading("Loading messages…");
    try { await ensureData(); } catch (e) { $("#chBody", S.el).innerHTML = errorBox(e); return; }
    render();
  });
  $("#chRefresh", S.el).onclick = async () => {
    [...S.ctx.cache.keys()].filter((k) => k.startsWith("notifs")).forEach((k) => S.ctx.cache.delete(k));
    $("#chBody", S.el).innerHTML = loading("Loading messages…");
    try { await ensureData(); } catch (e) { $("#chBody", S.el).innerHTML = errorBox(e); return; }
    render();
  };
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-mode]"); if (!c) return;
    S.mode = c.dataset.mode; S.open = null; S.app = ""; S.sel = null;
    S.el.querySelectorAll("[data-mode]").forEach((x) => x.classList.toggle("on", x === c));
    render();
  };
  $("#chSelect", S.el).onclick = () => { S.sel = S.sel ? null : new Set(); S.open = null; render(); };
  $("#chApps", S.el).onclick = (e) => { const c = e.target.closest("[data-app]"); if (c) { S.app = c.dataset.app; S.open = null; render(); } };
  let t = null;
  $("#chSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); render(); }, 200); };
  const jump = ctx.cache.get("chatSearch");   // arriving from a contact's history -> open their chat
  if (jump) { ctx.cache.delete("chatSearch"); S.q = jump.toLowerCase(); $("#chSearch", S.el).value = jump; S.jump = jump.toLowerCase(); }
  try {
    await ensureData();
    let f = ctx.cache.get("chatflags");
    if (!f) { f = await loadChatFlags(ctx.dev).catch(() => new Set()); ctx.cache.set("chatflags", f); }
    S.flags = f;
  } catch (e) { $("#chBody", S.el).innerHTML = errorBox(e); return; }
  render();
}

/** Data source: newest messages (paged) for "All dates", or every message of the chosen day. */
const dataKey = () => (S.range ? "notifs:" + rangeKey(S.range) : "notifs");
const dataSrc = () => S.ctx.cache.get(dataKey());
async function ensureData() {
  if (dataSrc()) return;
  const data = { docs: [], cursor: null, all: false };
  if (!S.range) { await loadChunk(data); S.ctx.cache.set(dataKey(), data); return; }
  let cur = null;
  for (let i = 0; i < 10; i++) {
    let q = query(sub(S.ctx.dev, "notifications"), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(500));
    if (cur) q = query(q, startAfter(cur));
    const snap = await getDocs(q);
    snap.docs.forEach((d) => { const x = { id: d.id, ...d.data() }; if (!isNotifNoise(x)) data.docs.push(x); });
    if (snap.size < 500) break;
    cur = snap.docs[snap.docs.length - 1];
  }
  data.all = true;
  S.ctx.cache.set(dataKey(), data);
}

async function loadChunk(data) {
  let q = query(sub(S.ctx.dev, "notifications"), orderBy("time", "desc"), limit(CHUNK));
  if (data.cursor) q = query(q, startAfter(data.cursor));
  const snap = await getDocs(q);
  snap.docs.forEach((d) => { const x = { id: d.id, ...d.data() }; if (!isNotifNoise(x)) data.docs.push(x); });
  data.cursor = snap.docs[snap.docs.length - 1] || data.cursor;
  data.all = snap.size < CHUNK;
}

const isChat = (nf) => nf.ms || CHAT_PKGS.has(nf.package);
const appName = (g) => APP_NAMES[g.pkg] || g.app || g.pkg || "Other";

function groups() {
  const data = dataSrc() || { docs: [] }, m = new Map();
  for (const nf of data.docs) {
    if ((S.mode === "chats") !== !!isChat(nf)) continue;
    const c = S.mode === "chats" ? notifConv(nf) : { key: nf.package || nf.app || "?", conv: nf.app || nf.package || "App" };
    if (!m.has(c.key)) m.set(c.key, { key: c.key, name: c.conv, pkg: nf.package, app: nf.app, msgs: [], last: 0, group: !!nf.group });
    const g = m.get(c.key);
    g.msgs.push(nf); if ((nf.time || 0) > g.last) g.last = nf.time || 0;
    if (nf.group) g.group = true;
  }
  let list = [...m.values()];
  list.forEach((g) => {   // collapse re-posted duplicates, oldest -> newest
    const seen = new Set();
    g.msgs = g.msgs.sort((a, b) => (a.time || 0) - (b.time || 0)).filter((x) => {
      const k = (x.time || 0) + "|" + (x.text || "") + "|" + (x.sender || ""); if (seen.has(k)) return false; seen.add(k); return true;
    });
  });
  if (S.q) list = list.filter((g) => g.name.toLowerCase().includes(S.q) || g.msgs.some((x) => String(x.text || "").toLowerCase().includes(S.q)));
  return list.sort((a, b) => (S.flags.has(b.key) - S.flags.has(a.key)) || b.last - a.last);   // ⭐ chats first
}

function renderAppChips(list) {
  const counts = new Map();
  list.forEach((g) => { const a = appName(g); counts.set(a, (counts.get(a) || 0) + 1); });
  const apps = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (S.app && !counts.has(S.app)) S.app = "";
  $("#chApps", S.el).innerHTML = apps.length < 2 ? "" :
    '<span class="chip' + (!S.app ? " on" : "") + '" data-app="">All apps <span class="n">' + list.length + "</span></span>" +
    apps.map(([a, n]) => { const g = list.find((x) => appName(x) === a);
      return '<span class="chip' + (S.app === a ? " on" : "") + '" data-app="' + esc(a) + '">' + appEmoji(g.pkg) + " " + esc(a) + ' <span class="n">' + n + "</span></span>"; }).join("");
}

function preview(nf) {
  const t = nf.img ? "📷 Photo" + (nf.text && !/^(📷|📸|🖼)/.test(nf.text) ? " · " + nf.text : "") : (nf.text || nf.title || "");
  return (isOutgoing(nf) ? "You: " : nf.sender && nf.group && nf.sender !== "You" ? nf.sender + ": " : "") + t;
}
const when = (ms) => (dayKey(ms) === dayKey(Date.now()) ? fmtTime(ms) : fmtDay(ms));

function render() {
  const body = $("#chBody", S.el), data = dataSrc() || { docs: [], all: true };
  $("#chSelect", S.el).innerHTML = S.sel ? "Done" : icon("select", 16) + "Select";
  let list = groups();
  renderAppChips(list);
  if (S.app) list = list.filter((g) => appName(g) === S.app);
  S.list = list;
  if (S.jump) { const j = list.find((g) => g.name.toLowerCase() === S.jump); if (j) S.open = j.key; S.jump = null; }
  if (!list.length) {
    removeSelectBar(S.el);
    body.innerHTML = empty(S.mode === "chats" ? "💬" : "🔔", S.q ? "Nothing matches your search." : S.range ? "No messages on this day." :
      S.mode === "chats" ? "No chat messages captured yet." : "No other notifications.");
    return;
  }
  const wrap = h('<div class="chat-wrap' + (S.open ? " open" : "") + '"><div class="card conv-list"></div><div class="card thread"></div></div>');
  const cl = wrap.firstElementChild;
  cl.innerHTML = list.map((g) => {
    const last = g.msgs[g.msgs.length - 1], on = S.sel && S.sel.has(g.key);
    return '<div class="conv' + (S.open === g.key ? " on" : "") + (on ? " sel" : "") + '" data-k="' + esc(g.key) + '">' +
      (S.sel ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : "") + avatar(g.name, 40) +
      '<div class="grow"><div class="nm">' + (S.flags.has(g.key) ? "⭐ " : "") + appEmoji(g.pkg) + " " + esc(g.name) + '</div><div class="pv">' + esc(preview(last)) + "</div></div>" +
      '<div class="tm">' + esc(when(g.last)) + '<br><span class="badge">' + g.msgs.length + "</span></div></div>";
  }).join("") + (data.all ? "" : '<button class="more" id="chOlder">Load older messages</button>');
  cl.onclick = async (e) => {
    if (e.target.id === "chOlder") {
      e.target.disabled = true; e.target.textContent = "Loading…";
      try { await loadChunk(data); } catch (err) {}
      render(); return;
    }
    const c = e.target.closest(".conv"); if (!c) return;
    if (S.sel) { if (S.sel.has(c.dataset.k)) S.sel.delete(c.dataset.k); else S.sel.add(c.dataset.k); render(); return; }
    S.open = c.dataset.k; render();
  };
  body.innerHTML = ""; body.appendChild(wrap);
  const g = list.find((x) => x.key === S.open) || (window.innerWidth > 860 && !S.sel ? list[0] : null);
  if (g) { if (!S.open && window.innerWidth > 860) { S.open = g.key; const f = cl.querySelector(".conv"); if (f) f.classList.add("on"); } renderThread(wrap.lastElementChild, g); }
  else wrap.lastElementChild.innerHTML = '<div class="empty">' + (S.sel ? "Tap chats to select them." : "Pick a chat.") + "</div>";
  paintBar();
}

function paintBar() {
  if (!S.sel) { removeSelectBar(S.el); return; }
  const n = S.sel.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "star", label: icon("star", 15, "fill") + " Mark", disabled: !n }, { key: "unstar", label: icon("star", 15) + " Unmark", disabled: !n },
      { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: async (a) => {
      if (a === "all") { const allOn = S.list.every((g) => S.sel.has(g.key)); S.list.forEach((g) => allOn ? S.sel.delete(g.key) : S.sel.add(g.key)); render(); return; }
      const gs = S.list.filter((g) => S.sel.has(g.key));
      if (a === "star" || a === "unstar") { await flag(gs, a === "star"); S.sel = null; render(); return; }
      await removeChats(gs);
    },
  });
}

async function flag(gs, v) {
  try {
    await Promise.all(gs.map((g) => setChatImportant(S.ctx.dev, g, v)));
    gs.forEach((g) => v ? S.flags.add(g.key) : S.flags.delete(g.key));
    toast((v ? "Marked " : "Unmarked ") + gs.length + " chat" + (gs.length === 1 ? "" : "s"));
  } catch (e) { toast("Couldn't update: " + e.message); }
}

async function removeChats(gs) {
  const prot = gs.filter((g) => S.flags.has(g.key)), del = gs.filter((g) => !S.flags.has(g.key));
  if (!del.length) { toast("⭐ chats are protected — unmark them first."); return; }
  const msgs = del.reduce((a, g) => a + g.msgs.length, 0);
  if (!(await confirmBox({ title: "Delete " + del.length + " chat" + (del.length === 1 ? "" : "s") + "?",
    message: "All " + msgs + " messages go to the recycle bin (7 days). Photos are removed for good." + (prot.length ? " " + prot.length + " ⭐ chat(s) kept." : ""), okText: "Delete" }))) return;
  try {
    await deleteChats(S.ctx.dev, del);
    const ids = new Set(del.flatMap((g) => g.msgs.map((m) => m.id)));
    [...S.ctx.cache.keys()].filter((k) => k.startsWith("notifs")).forEach((k) => { const d = S.ctx.cache.get(k); d.docs = d.docs.filter((m) => !ids.has(m.id)); });
    S.ctx.cache.delete("ov_counts");
    toast("Moved " + msgs + " messages to the recycle bin");
  } catch (e) { toast("Delete failed: " + e.message); }
  S.sel = null; S.open = null; render();
}

function renderThread(box, g) {
  const starred = S.flags.has(g.key);
  box.innerHTML = '<div class="thread-h"><button class="small ghost back-btn" aria-label="Back" title="Back">' + icon("left", 20) + '</button>' + avatar(g.name, 34) +
    '<div class="grow"><div style="font-weight:600">' + esc(g.name) + '</div><div class="muted small">' + appEmoji(g.pkg) + " " + esc(g.app || g.pkg || "") +
    (g.group ? " · group" : "") + " · " + g.msgs.length + ' messages</div></div>' +
    '<button class="small ghost" data-t="star" title="Important">' + icon("star", 16, starred ? "fill" : "") + '</button><button class="small ghost" data-t="del" title="Delete chat">' + icon("trash", 16) + '</button></div><div class="thread-b"></div>';
  $(".back-btn", box).onclick = () => { S.open = null; S.shown = null; render(); };
  // Phones: bring a newly opened conversation to the top of the screen (not on re-renders).
  if (S.shown !== g.key && innerWidth <= 860) requestAnimationFrame(() => box.scrollIntoView({ block: "start", behavior: "smooth" }));
  S.shown = g.key;
  box.querySelector('[data-t="star"]').onclick = async () => { await flag([g], !starred); render(); };
  box.querySelector('[data-t="del"]').onclick = () => removeChats([g]);
  const tb = $(".thread-b", box);
  let lastDay = "", html = "";
  for (const nf of g.msgs) {
    const dk = dayKey(nf.time || 0);
    if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(nf.time || 0)) + "</div>"; lastDay = dk; }
    const out = isOutgoing(nf);
    const who = S.mode === "chats" ? (g.group && !out && nf.sender && nf.sender !== "You" ? '<div class="who">' + esc(nf.sender) + "</div>" : "")
      : (nf.title ? '<div class="who">' + esc(nf.title) + "</div>" : "");
    html += '<div class="msg tap' + (out ? " out" : "") + '" data-mid="' + esc(nf.id) + '">' + who + esc(nf.text || "") +
      (nf.img ? '<img data-img="' + esc(nf.img) + '" alt="photo">' : "") +
      '<div class="at">' + esc(fmtTime(nf.time || 0)) + "</div></div>";
  }
  tb.innerHTML = html;
  tb.scrollTop = tb.scrollHeight;
  tb.querySelectorAll("img[data-img]").forEach(loadPhoto);
  // Open the tapped photo in an in-page viewer. window.open() with a data: URL is blocked on
  // mobile browsers, which is why tapping a received photo did nothing on the phone.
  tb.onclick = (e) => {
    if (e.target.tagName === "IMG" && e.target.src) { imageLightbox(e.target.src, g.name + " · photo"); return; }
    const bub = e.target.closest(".msg[data-mid]"); if (!bub) return;
    const nf = g.msgs.find((x) => x.id === bub.dataset.mid); if (!nf) return;
    openDetail(S.ctx, { kind: "chat", time: nf.time, pkg: nf.package, app: nf.app, text: nf.text,
      sender: nf.sender, dir: nf.dir, conv: notifConv(nf).conv, group: g.group, img: nf.img, id: nf.id });
  };
}

const photoCache = new Map();
async function loadPhoto(img) {
  const id = img.dataset.img;
  if (!photoCache.has(id)) {
    photoCache.set(id, getDoc(doc(db, "devices", S.ctx.dev, "notifImages", id))
      .then((d) => d.exists() && d.data().image ? "data:image/" + (d.data().fmt || "jpeg") + ";base64," + d.data().image : "")
      .catch(() => ""));
  }
  const src = await photoCache.get(id);
  if (src) img.src = src; else img.replaceWith(h('<div class="muted small">📷 Photo (not available)</div>'));
}

/** Used by the Calls tab's contact history: open a chat by name. */
export function chatsFor(ctx, name) {
  const data = ctx.cache.get("notifs"); if (!data) return [];
  const n = String(name || "").toLowerCase();
  return data.docs.filter((nf) => isChat(nf) && notifConv(nf).conv.toLowerCase() === n);
}

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

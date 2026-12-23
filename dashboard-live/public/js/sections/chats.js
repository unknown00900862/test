import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { latestShots } from "../shotstore.js";
import { eventsByConv } from "../evstore.js";
import { archiveBanner } from "../archive.js";
import { $, esc, h, avatar, avatarImg, contactPhotoSrc, appEmoji, fmtTime, fmtTimeSec, fmtDay, dayKey, notifConv, isNotifNoise, isOutgoing, APP_NAMES, CHAT_PKGS,
  loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, dateFilter, rangeKey, imageLightbox, fullSrc, sheet,
  isDeletedText, matchDeleted, delBadge } from "../util.js";
import { loadChatFlags, setChatImportant, deleteChats } from "../actions.js";
import { loadContacts } from "./contacts.js";
import { openDetail } from "../detail.js";
import { ensureKey, geminiVision, urlToB64, forgetKey } from "../ai.js";

const photoFor = (name) => (S && S.photoByName && S.photoByName.get(String(name || "").trim().toLowerCase())) || "";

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
    // Contact photos (local address book) keyed by name, to show real pictures on chat avatars.
    S.photoByName = new Map();
    try { (await loadContacts(ctx)).forEach((c) => { const s = contactPhotoSrc(c); if (s && c.displayName) S.photoByName.set(c.displayName.trim().toLowerCase(), s); }); } catch (e) {}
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
  if (isDeletedText(nf.text)) return "🚫 Deleted message";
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
  if (S.range) archiveBanner(S.ctx.dev, S.range).then((b) => { if (b && S && body.isConnected && !body.querySelector(".archived-banner")) body.prepend(h(b)); });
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
      (S.sel ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : "") + avatarImg(photoFor(g.name), g.name, 40) +
      '<div class="grow"><div class="nm">' + (S.flags.has(g.key) ? "⭐ " : "") + appEmoji(g.pkg) + " " + esc(g.name) +
      (g.msgs.some((m) => isDeletedText(m.text)) ? " " + delBadge(g.msgs.filter((m) => isDeletedText(m.text)).length + " deleted") : "") +
      '</div><div class="pv">' + esc(preview(last)) + "</div></div>" +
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

// "<name> reacted <emoji> to your <thing>" / "Reacted <emoji> to your message" / "<name> liked your message"
const REACT_RE = /^(?:(.{1,60}?)\s+)?(reacted|liked)\s*([^\s\p{L}\p{N}]{1,8})?\s*(?:to\s+)?(?:your|their|a|an)\s+(message|story|post|reel|photo|comment|video|note)\b/iu;
const PERSON_RE = /friend suggestion|friend request|people you may know|started following|follow request|wants to follow|tagged you|mentioned you|accepted your|sent you a friend/i;
function personKind(nf) {
  const t = (nf.title || "") + " " + (nf.text || "");
  return /suggestion|may know/i.test(t) ? "👥 Friend suggestion" : /friend request|sent you a friend/i.test(t) ? "➕ Friend request" : /accepted/i.test(t) ? "✅ Accepted request"
    : /follow/i.test(t) ? "👤 New follower" : /tagged|mentioned/i.test(t) ? "🏷️ Tagged / mentioned" : "👤 " + (nf.app || "Notification");
}
/** Pull the person's name/id out of e.g. "You have a new friend suggestion: Ravi Kumar". */
function personName(nf) {
  const t = String(nf.text || "");
  let m = t.match(/(?:suggestion|request)s?\s*(?:from)?\s*[:\-]\s*(.+?)\.?$/i) || t.match(/^(.+?) (?:started following|sent you a friend|wants to follow|accepted your|tagged you|mentioned you)/i);
  return m ? m[1].trim() : (nf.title && !/^(facebook|instagram|messenger)$/i.test(nf.title) ? nf.title : "");
}

/** Message text with links turned into tappable link cards (like the apps show them). */
function linkify(text) {
  const parts = String(text).split(/((?:https?:\/\/|www\.)[^\s<]+)/gi);
  return parts.map((p, i) => {
    if (i % 2 === 0) return esc(p);
    const url = /^www\./i.test(p) ? "https://" + p : p;
    let host = ""; try { host = new URL(url).hostname.replace(/^www\./, ""); } catch (e) {}
    const kind = /youtu\.?be/i.test(host) ? "▶️ YouTube" : /instagram/i.test(host) ? "📸 Instagram" : /facebook|fb\.watch/i.test(host) ? "📘 Facebook" : /t\.me|telegram/i.test(host) ? "✈️ Telegram" : "🔗 Link";
    return '<a class="lnk-card" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer"><span class="lk">' + kind + " · " + esc(host) + '</span><span class="lu">' + esc(p) + "</span></a>";
  }).join("");
}
const mediaLabel = (mime) => /^video/.test(mime) ? "🎬 Video" : /^audio/.test(mime) ? "🎤 Voice message" : /pdf/.test(mime) ? "📄 PDF document" : /sticker|webp/.test(mime) ? "🙂 Sticker" : "📎 Attachment (" + esc(mime) + ")";

function renderThread(box, g) {
  const starred = S.flags.has(g.key);
  box.innerHTML = '<div class="thread-h"><button class="small ghost back-btn" aria-label="Back" title="Back">' + icon("left", 20) + '</button>' + avatarImg(photoFor(g.name), g.name, 34) +
    '<div class="grow"><div style="font-weight:600">' + esc(g.name) + '</div><div class="muted small">' + appEmoji(g.pkg) + " " + esc(g.app || g.pkg || "") +
    (g.group ? " · group" : "") + " · " + g.msgs.length + ' messages</div></div>' +
    (S.mode === "chats" ? '<button class="small ghost" data-t="ai" title="Read this chat from the screenshots (AI)">✨</button>' : "") +
    '<button class="small ghost" data-t="star" title="Important">' + icon("star", 16, starred ? "fill" : "") + '</button><button class="small ghost" data-t="del" title="Delete chat">' + icon("trash", 16) + '</button></div><div class="thread-b"></div>';
  $(".back-btn", box).onclick = () => { S.open = null; S.shown = null; render(); };
  const aiBtn = box.querySelector('[data-t="ai"]'); if (aiBtn) aiBtn.onclick = () => aiFromScreens(g);
  // Phones: bring a newly opened conversation to the top of the screen (not on re-renders).
  if (S.shown !== g.key && innerWidth <= 860) requestAnimationFrame(() => box.scrollIntoView({ block: "start", behavior: "smooth" }));
  S.shown = g.key;
  box.querySelector('[data-t="star"]').onclick = async () => { await flag([g], !starred); render(); };
  box.querySelector('[data-t="del"]').onclick = () => removeChats([g]);
  const tb = $(".thread-b", box);
  let lastDay = "", html = "";
  // Deleted messages: the "This message was deleted" re-post is merged into the ORIGINAL bubble,
  // which is shown in red with the recovered text. If the original was never captured, the
  // placeholder is shown in red saying so.
  const { orig, deletedIds } = matchDeleted(g.msgs);
  const shownAsOrig = new Set([...orig.values()].filter(Boolean).map((o) => o.id));
  for (const nf of g.msgs) {
    const ph = isDeletedText(nf.text);
    if (ph && orig.get(nf.id)) continue;            // merged into the original bubble
    // Reactions ("Ravi reacted 😂 to your message", "Reacted ❤️ to your story", "liked your message")
    // are shown as a small pill saying who reacted with what to what - not as a chat bubble.
    const rx = String(nf.text || "").match(REACT_RE);
    if (rx) {
      const dkr = dayKey(nf.time || 0);
      if (dkr !== lastDay) { html += '<div class="sep">' + esc(fmtDay(nf.time || 0)) + "</div>"; lastDay = dkr; }
      const who = isOutgoing(nf) ? "You" : (rx[1] && rx[1].trim()) || (nf.sender && nf.sender !== "You" ? nf.sender : g.name);
      const emo = rx[3] || (/liked/i.test(rx[2] || "") ? "❤️" : "👍");
      html += '<div style="text-align:center"><span class="reaction-pill" data-mid="' + esc(nf.id) + '"><span style="font-size:20px">' + esc(emo) + "</span> <b>" + esc(who) + "</b> reacted to " +
        (isOutgoing(nf) ? "their " : "your ") + esc((rx[4] || "message").toLowerCase()) + ' <span class="muted small">' + esc(fmtTime(nf.time || 0)) + "</span></span></div>";
      continue;
    }
    const dk = dayKey(nf.time || 0);
    if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(nf.time || 0)) + "</div>"; lastDay = dk; }
    const out = isOutgoing(nf);
    const who = S.mode === "chats" ? (g.group && !out && nf.sender && nf.sender !== "You" ? '<div class="who">' + esc(nf.sender) + "</div>" : "")
      : (nf.title ? '<div class="who">' + esc(nf.title) + "</div>" : "");
    const del = deletedIds.has(nf.id) && shownAsOrig.has(nf.id);
    const tag = del ? '<div class="del-tag">🚫 This message was deleted' + (out ? " by you" : " by the sender") + " — recovered:</div>"
      : ph ? '<div class="del-tag">🚫 ' + esc(nf.text) + '</div><div class="muted small">The original wasn’t captured (it arrived while the phone wasn’t recording notifications). Check “Also seen on screen” below and the screenshots.</div>' : "";
    // Social "person" notifications (friend suggestion / request, new follower…): show them as a
    // profile card with the picture the app attached (saved by the phone from v1.40).
    const person = S.mode !== "chats" && (nf.icon || PERSON_RE.test((nf.title || "") + " " + (nf.text || "")));
    if (person) {
      const nm = personName(nf);
      html += '<div class="msg tap person-card" data-mid="' + esc(nf.id) + '">' +
        (nf.icon ? '<img class="ppic" data-img="' + esc(nf.icon) + '" alt="">' : avatar(nm || nf.app || "?", 52)) +
        '<div class="grow"><div class="pc-k">' + esc(personKind(nf)) + '</div><div class="pc-n">' + esc(nm || nf.title || "") + '</div><div class="muted small">' + esc(nf.text || "") + "</div>" +
        '<div class="at">' + esc(fmtTime(nf.time || 0)) + "</div></div></div>";
      continue;
    }
    html += '<div class="msg tap' + (out ? " out" : "") + (del || ph ? " deleted" : "") + '" data-mid="' + esc(nf.id) + '">' + who + tag + (ph ? "" : linkify(nf.text || "")) +
      (nf.img ? '<img data-img="' + esc(nf.img) + '" alt="photo">' : "") +
      (nf.mime && !nf.img && !/^image\//.test(nf.mime) ? '<div class="att">' + mediaLabel(nf.mime) + "</div>" : "") +
      '<div class="at">' + esc(fmtTime(nf.time || 0)) + (out ? ' <span class="tick">✓✓</span>' : "") + "</div></div>";
  }
  tb.innerHTML = html;
  tb.scrollTop = tb.scrollHeight;
  tb.querySelectorAll("img[data-img]").forEach(loadPhoto);
  if (S.mode === "chats") loadOnScreen(tb, g);
  // Open the tapped photo in an in-page viewer. window.open() with a data: URL is blocked on
  // mobile browsers, which is why tapping a received photo did nothing on the phone.
  tb.onclick = (e) => {
    if (e.target.closest("a.lnk-card")) return;
    if (e.target.tagName === "IMG" && e.target.src) { imageLightbox(e.target.src, g.name + " · photo"); return; }
    const bub = e.target.closest(".msg[data-mid]"); if (!bub) return;
    const nf = g.msgs.find((x) => x.id === bub.dataset.mid); if (!nf) return;
    openDetail(S.ctx, { kind: "chat", time: nf.time, pkg: nf.package, app: nf.app, text: nf.text,
      sender: nf.sender, dir: nf.dir, conv: notifConv(nf).conv, group: g.group, img: nf.img, id: nf.id });
  };
}

// WhatsApp (and most apps) post NO notification for messages the child SENDS, so those never reach
// the notification-based thread above. The on-screen text capture (events) usually read them off the
// chat screen though — surface those here, de-duped against what's already shown. We don't know the
// exact original send time (events carry the capture time), so they're shown in their own block
// rather than interleaved, which would misplace scrolled-back history.
const normMsg = (t) => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
const isNoiseLine = (t) => { const s = String(t || "").trim(); return !s || s.length < 2 || /^\d{1,2}:\d{2}(\s?[ap]m)?$/i.test(s) || /^(today|yesterday|online|typing…?)$/i.test(s); };

async function loadOnScreen(tb, g) {
  const key = "onscreen:" + g.key;
  let extras = S.ctx.cache.get(key);
  if (!extras) {
    try {
      const evs = await eventsByConv(S.ctx.dev, g.name, 400);
      const have = new Set(g.msgs.map((m) => normMsg(m.text))), seen = new Set();
      extras = [];
      evs.forEach((x) => {
        if (x.type !== "message") return;
        const n = normMsg(x.text);
        if (!n || isNoiseLine(x.text) || have.has(n) || seen.has(n)) return;
        seen.add(n); extras.push({ text: x.text, time: x.time || 0, dir: x.dir || "" });
      });
      extras.sort((a, b) => a.time - b.time);
      S.ctx.cache.set(key, extras);
    } catch (e) { extras = []; }
  }
  if (!extras.length || S.open !== g.key) return;
  const block = document.createElement("div");
  block.innerHTML = '<div class="sep">👁 Also seen on screen — read off the chat screen (includes sent messages, which don’t notify)</div>' +
    extras.map((m, i) => {
      if (isDeletedText(m.text)) {
        // The original was usually read off the screen earlier: the latest earlier line from the
        // same side of the chat. Shown as "likely", because on-screen capture has no message id.
        const prev = extras.slice(0, i).reverse().find((x) => !isDeletedText(x.text) && (x.dir || "") === (m.dir || "") && m.time - x.time < 6 * 3600000);
        return '<div class="msg onscreen deleted' + (m.dir === "out" ? " out" : "") + '"><div class="del-tag">🚫 ' + esc(m.text) + "</div>" +
          (prev ? '<div class="muted small">Likely the deleted message (seen on screen ' + esc(fmtTimeSec(prev.time)) + "):</div>" + linkify(prev.text) : '<div class="muted small">Original not captured.</div>') +
          '<div class="at">seen ' + esc(fmtTimeSec(m.time)) + "</div></div>";
      }
      return '<div class="msg onscreen' + (m.dir === "out" ? " out" : "") + '">' + (m.dir === "out" ? '<div class="who">You</div>' : "") + linkify(m.text) + '<div class="at">seen ' + esc(fmtTimeSec(m.time)) + "</div></div>";
    }).join("");
  tb.appendChild(block);
  tb.scrollTop = tb.scrollHeight;
}

// AI feature: read this chat straight from the screenshots (handles sent messages, direction and
// Telugu that the text capture can't). Opt-in, uses the parent's own free Gemini key.
async function aiFromScreens(g) {
  const appLabel = APP_NAMES[g.pkg] || g.app || "the app";
  const key = await ensureKey("This sends up to 6 recent screenshots of " + appLabel + " to Google’s free AI (Gemini) so it can read this conversation — including messages the child sent (which don’t notify) and Telugu text. The images go to Google. Get a free key at aistudio.google.com.");
  if (!key) return;
  const { el, close } = sheet("✨ AI — " + g.name, loading("Finding recent screenshots of this chat…"));
  try {
    // Newest screenshots taken while this chat's app was in the foreground (single-field query +
    // client-side filter, so no composite index is needed).
    const shots = (await latestShots(S.ctx.dev, 60)).filter((s) => s.pkg === g.pkg).slice(0, 6);
    if (!shots.length) { el.innerHTML = '<p class="muted">No recent screenshots of ' + esc(appLabel) + " were captured, so there’s nothing for the AI to read. Open Screenshots to check capture is on.</p>"; return; }
    el.innerHTML = loading("Reading " + shots.length + " screenshot" + (shots.length > 1 ? "s" : "") + " with AI…");
    const imgs = [];
    for (const s of shots) { const u = fullSrc(s); if (!u) continue; try { imgs.push(await urlToB64(u)); } catch (e) {} }
    if (!imgs.length) { el.innerHTML = '<p class="muted">Couldn’t load the screenshot images.</p>'; return; }
    const prompt = 'These are phone screenshots of a chat with "' + g.name + '" in ' + appLabel +
      '. Transcribe the visible conversation as a clean list in order. Mark who sent each message: "Child" for messages the phone owner sent (usually right-aligned / green bubbles) and "' + g.name +
      '" for received ones. Preserve the original language exactly (including Telugu) and keep emojis. Only transcribe what is actually visible — never guess or invent. If no chat text is visible, say so.';
    const out = await geminiVision(key, prompt, imgs);
    el.innerHTML = '<div style="white-space:pre-wrap;line-height:1.6">' + esc(out || "The AI returned nothing.") + "</div>" +
      '<div class="muted small" style="margin-top:12px">Read by Google Gemini from ' + imgs.length + " screenshot(s). AI can misread — check the screenshots for anything important. <a href=\"#\" id=\"aiForget\">Forget API key</a></div>";
    const fg = el.querySelector("#aiForget"); if (fg) fg.onclick = (e) => { e.preventDefault(); forgetKey(); toast("API key forgotten"); close(); };
  } catch (e) {
    el.innerHTML = errorBox(e) + '<p class="muted small"><a href="#" id="aiReset">Change the API key</a></p>';
    const rb = el.querySelector("#aiReset"); if (rb) rb.onclick = (ev) => { ev.preventDefault(); forgetKey(); close(); toast("Key cleared — tap ✨ again"); };
  }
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
  if (src) img.src = src;
  else if (img.classList.contains("ppic")) img.replaceWith(h(avatar("?", 52)));
  else img.replaceWith(h('<div class="muted small">📷 Photo (not available)</div>'));
}

/** Used by the Calls tab's contact history: open a chat by name. */
export function chatsFor(ctx, name) {
  const data = ctx.cache.get("notifs"); if (!data) return [];
  const n = String(name || "").toLowerCase();
  return data.docs.filter((nf) => isChat(nf) && notifConv(nf).conv.toLowerCase() === n);
}

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

// "Links & text" — the accessibility text capture written by the app to devices/{id}/events.
// Three kinds: link (a URL opened/tapped), message (a chat line read off the screen, survives
// deletion), tap (a button/link label that was pressed). All captured on-device; emojis kept.
import { db, sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { eventsRange, eventsPage } from "../evstore.js";
import { archiveBanner } from "../archive.js";
import { $, esc, h, avatar, avatarImg, contactPhotoSrc, numKey, appEmoji, APP_NAMES, fmtTime, fmtTimeSec, fmtDay, dayKey, loading, empty, errorBox,
  toast, confirmBox, isTrackedApp, dateFilter, rangeKey, selectBar, removeSelectBar, busy, isDeletedText, delBadge } from "../util.js";
import { icon } from "../icons.js";
import { loadContacts } from "./contacts.js";
import { openDetail } from "../detail.js";
import { purgeEvents, binEvents, setEventImportant } from "../actions.js";

const CHUNK = 200;
const TYPES = [["all", "All"], ["link", "🔗 Links"], ["message", "💬 Messages"], ["tap", "👆 Taps"]];
let S = null;

// Who/what a capture was about: the chat title the app read (conv), else the profile pulled from
// common patterns ("Reply to <name>", "<name> • 55m" story age), else the app name. This is what lets
// us group "in which profile did what".
const PROFILE_RE = [/^reply(?:ing)? to (.{2,40}?)(?:\.{2,}|…|'s|$)/i, /^(.{2,40}?)\s*•\s*\d+\s*(?:m|min|h|hr|d|s|w)\b/i, /^(.{2,40}?)\s+(?:sent|shared|posted|added to)/i];
function profileOf(d) {
  if (d.conv) return d.conv;
  const t = String(d.text || "").trim();
  for (const re of PROFILE_RE) { const m = t.match(re); if (m) return m[1].trim(); }
  return APP_NAMES[d.pkg] || d.pkg || "Other";
}
// Drop obvious UI noise so the stream reads like real activity, not raw screen text.
const DUR_RE = /^\d+\s*(m|min|mins|h|hr|hrs|s|sec|secs|d|day|days|w)$/i;
const NAV_RE = /^(back|home|search|like|unlike|share|more|close|follow|following|unfollow|send|send message|camera|gallery|add|next|done|cancel|ok|reply|comment|view|play|pause|mute|unmute|save|edit|delete|settings|menu)$/i;
// Exact app-menu / chrome labels that are screen furniture, not real activity (WhatsApp new-call /
// new-group screens, tab bars, composer hints…). Matched whole-string so real messages slip through.
const UI_LABELS = [
  /^select contacts?$/i, /^\d+ contacts?$/i, /^add up to \d+/i, /^new call link$/i, /^call a number$/i,
  /^new contact$/i, /^schedule call$/i, /^frequently contacted$/i, /^new group$/i, /^new broadcast$/i,
  /^new community$/i, /^communities$/i, /^message yourself$/i, /^linked devices$/i, /^starred messages$/i,
  /^type a message$/i, /^chats?$/i, /^calls?$/i, /^updates?$/i, /^tap and hold to record/i, /^tap to .+/i,
  /^contacts on whatsapp$/i, /^invite to whatsapp$/i, /^create (group|call)/i, /^voice call$/i, /^video call$/i,
];
// Call-screen + common phone controls that show up as on-screen text but aren't conversation.
const CALL_UI = [
  /^turn speaker( ?phone)? (on|off)$/i, /^speaker( ?phone)?$/i, /^ringing/i, /^calling/i, /^connecting/i,
  /^end( call)?$/i, /^call ended$/i, /^incoming call$/i, /^outgoing call$/i, /^on hold$/i, /^hold$/i, /^resume$/i,
  /^mute$/i, /^unmute$/i, /^video$/i, /^voice$/i, /^add call$/i, /^keypad$/i, /^dial ?pad$/i, /^flip( camera)?$/i,
  /^swap( camera)?$/i, /^minim[iy]?z?e?$/i, /^decline$/i, /^accept$/i, /^answer$/i, /^reject$/i, /^record$/i,
  /^share$/i, /^more$/i, /^merge$/i, /^camera$/i, /^message$/i, /^call$/i, /^audio$/i, /^end to end encrypted$/i,
];
function isJunkCapture(d) {
  const t = String(d.text || d.url || "").trim();
  if (!t) return true;
  if (d.type === "link") return false;                 // always keep links
  if (DUR_RE.test(t)) return true;                      // "9m", "55m" story ages
  if (/^\d{1,2}:\d{2}/.test(t)) return true;            // bare timestamps
  if (NAV_RE.test(t)) return true;                      // nav/button words (for messages too, not just taps)
  if (CALL_UI.some((re) => re.test(t))) return true;    // call-screen controls (Share / Mute / End / Ringing…)
  if (UI_LABELS.some((re) => re.test(t))) return true;  // app-menu furniture
  return t.length < 2;
}
const nameLc = (n) => String(n || "").trim().toLowerCase();
const photoFor = (name) => (S && S.contactByName && (S.contactByName.get(nameLc(name)) || {}).photo) || "";
const numFor = (name) => (S && S.contactByName && (S.contactByName.get(nameLc(name)) || {}).number) || "";

export async function mount(view, ctx) {
  S = { ctx, type: "all", q: "", app: "", date: { k: "all" }, range: null, el: null, sel: null, grouped: true, contactByName: new Map() };
  // Contact names → photo + number, so a conversation group shows the real picture and number.
  loadContacts(ctx).then((cs) => cs.forEach((c) => { if (c.displayName) S.contactByName.set(nameLc(c.displayName), { photo: contactPhotoSrc(c), number: (c.numbers || [])[0] || "" }); })).catch(() => {});
  S.el = h('<div><div class="page-h"><h2>Links &amp; text</h2><span class="sp"></span>' +
    TYPES.map(([k, l]) => '<span class="chip' + (k === "all" ? " on" : "") + '" data-type="' + k + '">' + l + "</span>").join("") +
    '<button class="small" id="evGroup" title="Group by profile / chat">' + icon("users", 15) + " By profile</button>" +
    '<button class="small" id="evSelect">' + icon("select", 16) + "Select</button>" +
    '<button class="small ghost" id="evClean" title="Remove system-app noise">🧹 Clean up</button>' +
    '<button class="small ghost" id="evRefresh" title="Reload">' + icon("refresh", 16) + "</button></div>" +
    '<div class="filters"><input type="search" id="evSearch" placeholder="Search links or text">' +
    '<div class="chips" id="evDates"></div><div class="chips" id="evApps"></div></div>' +
    '<div id="evBody">' + loading("Loading…") + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  dateFilter($("#evDates", S.el), S.date, async (r) => {
    S.range = r; $("#evBody", S.el).innerHTML = loading("Loading…");
    try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
    render();
  });
  $("#evRefresh", S.el).onclick = async () => {
    [...S.ctx.cache.keys()].filter((k) => k.startsWith("events")).forEach((k) => S.ctx.cache.delete(k));
    $("#evBody", S.el).innerHTML = loading("Loading…");
    try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
    render();
  };
  $("#evClean", S.el).onclick = cleanupNoise;
  $("#evSelect", S.el).onclick = () => { S.sel = S.sel ? null : new Set(); render(); };
  $("#evGroup", S.el).onclick = () => { S.grouped = !S.grouped; render(); };
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-type]"); if (!c) return;
    S.type = c.dataset.type;
    S.el.querySelectorAll("[data-type]").forEach((x) => x.classList.toggle("on", x === c));
    render();
  };
  $("#evApps", S.el).onclick = (e) => { const c = e.target.closest("[data-app]"); if (c) { S.app = c.dataset.app; render(); } };
  let t = null;
  $("#evSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); render(); }, 200); };

  try { await ensureData(); } catch (e) { $("#evBody", S.el).innerHTML = errorBox(e); return; }
  render();
}

const dataKey = () => "events:" + rangeKey(S.range);
const dataSrc = () => S.ctx.cache.get(dataKey());

async function ensureData() {
  if (dataSrc()) return;
  const data = { docs: [], pager: {}, all: false };
  if (!S.range) { await loadChunk(data); }
  else {
    data.docs = await eventsRange(S.ctx.dev, S.range.from, S.range.to, 5000);
    data.all = true;
  }
  S.ctx.cache.set(dataKey(), data);
}

async function loadChunk(data) {
  if (!data.pager) data.pager = {};
  const more = await eventsPage(S.ctx.dev, data.pager, CHUNK);
  data.docs = data.docs.concat(more).sort((a, b) => (b.time || 0) - (a.time || 0));
  data.all = data.pager.all;
}

const appName = (pkg) => APP_NAMES[pkg] || pkg || "Other";

function filtered() {
  let docs = (dataSrc() || { docs: [] }).docs.filter((d) => isTrackedApp(d.pkg) && !isJunkCapture(d));   // social/browsers, de-noised
  if (S.type !== "all") docs = docs.filter((d) => d.type === S.type);
  if (S.app) docs = docs.filter((d) => appName(d.pkg) === S.app);
  if (S.q) docs = docs.filter((d) => String(d.text || "").toLowerCase().includes(S.q) || String(d.url || "").toLowerCase().includes(S.q) || profileOf(d).toLowerCase().includes(S.q));
  return docs;   // already newest-first from the query
}

function renderAppChips(docs) {
  const counts = new Map();
  docs.forEach((d) => { const a = appName(d.pkg); counts.set(a, (counts.get(a) || 0) + 1); });
  const apps = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (S.app && !counts.has(S.app)) S.app = "";
  $("#evApps", S.el).innerHTML = apps.length < 2 ? "" :
    '<span class="chip' + (!S.app ? " on" : "") + '" data-app="">All apps <span class="n">' + docs.length + "</span></span>" +
    apps.map(([a, n]) => { const d = docs.find((x) => appName(x.pkg) === a);
      return '<span class="chip' + (S.app === a ? " on" : "") + '" data-app="' + esc(a) + '">' + appEmoji(d.pkg) + " " + esc(a) + ' <span class="n">' + n + "</span></span>"; }).join("");
}

/** For an on-screen "This message was deleted" line: the latest earlier captured line from the same
 *  chat and side - the message that was most likely deleted (on-screen text has no message id). */
function likelyDeleted(d) {
  const docs = (dataSrc() || { docs: [] }).docs;
  return docs.filter((x) => x.type === "message" && x.conv === d.conv && (x.dir || "") === (d.dir || "") && (x.time || 0) < (d.time || 0) && !isDeletedText(x.text))
    .sort((a, b) => (b.time || 0) - (a.time || 0))[0] || null;
}
function deletedHtml(d) {
  const o = likelyDeleted(d);
  return delBadge(d.text || "This message was deleted") + '<div class="del-text">' + (o ? '<span class="muted small">likely: </span>' + esc(o.text || "") : '<span class="muted small">original not captured</span>') + "</div>";
}

const EMOJI_ONLY = (t) => { const x = String(t || "").trim(); return !!x && x.length <= 16 && !/[\p{L}\p{N}]/u.test(x); };
/** Chat name pulled from the text itself ("Reply to X", "X • 5m"), or "" when unknown. */
function profileFromText(d) {
  const t = String(d.text || "").trim();
  for (const re of PROFILE_RE) { const m = t.match(re); if (m) return m[1].trim(); }
  return "";
}
/** Thread body: day separators; a burst of 3+ emoji-only lines read within a few seconds is an
 *  emoji picker / reaction bar that was OPEN on screen (not sent) -> one grey line; a lone emoji is
 *  shown as a reaction / emoji message. */
function threadHtml(items) {
  let html = "", lastDay = "";
  for (let i = 0; i < items.length; i++) {
    const d = items[i];
    const dk = dayKey(d.time || 0);
    if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(d.time || 0)) + "</div>"; lastDay = dk; }
    if (d.type !== "link" && EMOJI_ONLY(d.text)) {
      let j = i; while (j + 1 < items.length && EMOJI_ONLY(items[j + 1].text) && (items[j + 1].time || 0) - (items[j].time || 0) < 5000) j++;
      if (j - i >= 2) {
        const em = items.slice(i, j + 1).map((x) => x.text.trim());
        html += '<div class="ev-sys">😀 Emoji / reaction picker was open on screen — ' + esc(em.slice(0, 12).join(" ")) + (em.length > 12 ? " …" : "") +
          ' <span class="muted">(' + em.length + " emojis shown to choose from, not sent) · " + esc(fmtTime(d.time || 0)) + "</span></div>";
        i = j; continue;
      }
      const out = d.dir === "out";
      html += '<div class="msg ev-msg tap ev-react' + (out ? " out" : "") + '" data-id="' + esc(d.id) + '"><div class="who">' + (out ? "You reacted / sent" : "Reaction / emoji" + (d.conv ? " from " + esc(d.conv) : "")) +
        '</div><span class="big-emoji">' + esc(d.text.trim()) + '</span><div class="at">' + esc(fmtTime(d.time || 0)) + " · ℹ️</div></div>";
      continue;
    }
    html += convBubble(d);
  }
  return html;
}

// A chat bubble for the conversation view: right + "You" when the child sent it, else left.
function convBubble(d) {
  const out = d.dir === "out";
  if (isDeletedText(d.text)) return '<div class="msg ev-msg tap deleted' + (out ? " out" : "") + '" data-id="' + esc(d.id) + '">' + deletedHtml(d) + '<div class="at">' + esc(fmtTime(d.time || 0)) + " · ℹ️</div></div>";
  let bodyHtml;
  if (d.type === "link" && d.url) {
    const u = esc(d.url), safe = /^https?:\/\//i.test(d.url) ? u : "https://" + u;
    bodyHtml = "🔗 " + '<a class="ev-url" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">' + u + "</a>";
  } else bodyHtml = esc(d.text || "");
  return '<div class="msg ev-msg tap' + (out ? " out" : "") + '" data-id="' + esc(d.id) + '">' +
    (out ? '<div class="who">You</div>' : "") + bodyHtml +
    '<div class="at">' + esc(fmtTime(d.time || 0)) + " · ℹ️</div></div>";
}

function rowHtml(d) {
  const icn = d.type === "link" ? "🔗" : d.type === "tap" ? "👆" : "💬", on = S.sel && S.sel.has(d.id);
  let main;
  if (d.type === "link" && d.url) {
    const u = esc(d.url), safe = /^https?:\/\//i.test(d.url) ? u : "https://" + u;
    main = S.sel ? '<span class="ev-url">' + u + "</span>"
      : '<a class="ev-url" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">' + u + "</a>" +
        '<button class="ev-copy" data-copy="' + u + '" title="Copy link">' + icon("copy", 14) + "</button>";
  } else if (isDeletedText(d.text)) {
    main = deletedHtml(d);
  } else {
    main = '<span class="ev-txt">' + esc(d.text || "") + "</span>";
  }
  const who = d.conv || "";   // in grouped mode the card header already shows the profile
  return '<div class="ev-row tap' + (on ? " sel" : "") + '" data-id="' + esc(d.id) + '">' +
    (S.sel ? '<span class="rpick">' + (on ? "✓" : "") + "</span>" : '<span class="ev-ic">' + icn + "</span>") +
    (S.sel ? '<span class="ev-ic">' + icn + "</span>" : "") +
    '<div class="grow"><div class="ev-main">' + main + "</div>" +
    '<div class="ev-meta muted small">' + appEmoji(d.pkg) + " " + esc(appName(d.pkg)) +
    (d.important ? " · ⭐" : "") +
    (d.type === "message" && d.dir === "out" ? " · ➡ you sent" : d.type === "message" && d.dir === "in" ? " · ⬅ received" : "") +
    (!S.grouped && who ? " · 👤 " + esc(who) : "") +
    (d.category && d.category !== "other" ? " · " + esc(d.category) : "") + " · " + esc(fmtTimeSec(d.time || 0)) +
    (S.sel ? "" : ' · <span class="ev-info">ℹ️ details</span>') + "</div></div></div>";
}

function render() {
  const body = $("#evBody", S.el), data = dataSrc() || { docs: [], all: true };
  if (S.range) archiveBanner(S.ctx.dev, S.range).then((b) => { if (b && S && body.isConnected && !body.querySelector(".archived-banner")) body.prepend(h(b)); });
  const docs = filtered();
  S.docs = docs;
  $("#evSelect", S.el).innerHTML = S.sel ? "Done" : icon("select", 16) + "Select";
  const gb = $("#evGroup", S.el); if (gb) { gb.innerHTML = icon("users", 15) + (S.grouped ? " By profile" : " Flat list"); gb.classList.toggle("on", S.grouped); }
  renderAppChips(docs);
  if (!docs.length) {
    body.innerHTML = empty("🔗", S.q ? "Nothing matches your search." :
      S.range ? "No links or text captured on this day." :
      "No links or text captured yet. The app needs v1.16+ with text capture enabled.");
    paintBar();
    return;
  }
  let html;
  if (S.grouped && !S.sel) {
    // Conversation view, laid out like the Chats page: list of chats / app sessions on the left, the
    // thread on the right. Captures with a chat name group by that name; the rest group by app +
    // session (a new session after 10 idle minutes) instead of one big "Instagram" pile.
    const gm = new Map(), sessions = new Map();
    const asc = docs.filter((d) => d.type !== "tap").slice().sort((a, b) => (a.time || 0) - (b.time || 0));
    for (const d of asc) {
      let key, name;
      const prof = d.conv || profileFromText(d);
      if (prof) { key = "c|" + nameLc(prof); name = prof; }
      else {
        const app = d.pkg || "?", last = sessions.get(app);
        if (!last || (d.time || 0) - last.end > 10 * 60000) sessions.set(app, { start: d.time || 0, end: d.time || 0 });
        const ss = sessions.get(app); ss.end = d.time || 0;
        key = "s|" + app + "|" + ss.start; name = appName(d.pkg);
        if (!gm.has(key)) gm.set(key, { key, name, pkg: d.pkg, items: [], last: 0, session: ss });
      }
      if (!gm.has(key)) gm.set(key, { key, name, pkg: d.pkg, items: [], last: 0 });
      const g = gm.get(key); g.items.push(d); if ((d.time || 0) > g.last) g.last = d.time || 0;
    }
    const groups = [...gm.values()].filter((g) => g.items.length).sort((a, b) => b.last - a.last);
    S.groups = groups;
    if (!groups.length) { body.innerHTML = empty("💬", "No conversation text captured yet — only phone/app buttons were on screen."); paintBar(); return; }
    if (!S.openG || !groups.some((g) => g.key === S.openG)) S.openG = innerWidth > 860 ? groups[0].key : null;
    const sub = (g) => g.session ? "Browsing " + fmtTime(g.session.start) + (g.session.end - g.session.start > 60000 ? "–" + fmtTime(g.session.end) : "") : (numFor(g.name) || appName(g.pkg));
    const list = groups.map((g) => {
      const last = g.items[g.items.length - 1];
      const pv = last.type === "link" ? "🔗 " + (last.url || last.text || "") : isDeletedText(last.text) ? "🚫 Deleted message" : (last.text || "");
      return '<div class="conv' + (S.openG === g.key ? " on" : "") + '" data-g="' + esc(g.key) + '">' + avatarImg(g.session ? "" : photoFor(g.name), g.name, 40) +
        '<div class="grow"><div class="nm">' + appEmoji(g.pkg) + " " + esc(g.name) + (g.items.some((x) => isDeletedText(x.text)) ? " " + delBadge("deleted") : "") + '</div><div class="pv">' + esc(sub(g)) + " · " + esc(String(pv).slice(0, 60)) + "</div></div>" +
        '<div class="tm">' + esc(fmtTime(g.last)) + '<br><span class="badge">' + g.items.length + "</span></div></div>";
    }).join("");
    const g = groups.find((x) => x.key === S.openG);
    html = '<div class="chat-wrap' + (S.openG ? " open" : "") + '"><div class="card conv-list">' + list + '</div><div class="card thread">' +
      (g ? '<div class="thread-h"><button class="small ghost back-btn" data-back>' + icon("left", 20) + "</button>" + avatarImg(g.session ? "" : photoFor(g.name), g.name, 34) +
        '<div class="grow"><div style="font-weight:600">' + esc(g.name) + '</div><div class="muted small">' + appEmoji(g.pkg) + " " + esc(appName(g.pkg)) + " · " + esc(sub(g)) + " · " + g.items.length + " items</div></div></div>" +
        '<div class="thread-b ev-thread">' + threadHtml(g.items) + "</div>" : '<div class="empty">Pick a conversation.</div>') + "</div></div>";
  } else {
    html = '<div class="card ev-list">'; let lastDay = "";
    for (const d of docs) {
      const dk = dayKey(d.time || 0);
      if (dk !== lastDay) { html += '<div class="sep">' + esc(fmtDay(d.time || 0)) + "</div>"; lastDay = dk; }
      html += rowHtml(d);
    }
    html += "</div>";
  }
  if (!S.range && !data.all) html += '<button class="more" id="evOlder">Load older</button>';
  body.innerHTML = html;
  body.onclick = async (e) => {
    if (e.target.id === "evOlder") { e.target.disabled = true; e.target.textContent = "Loading…"; try { await loadChunk(data); } catch (err) {} render(); return; }
    if (e.target.closest("[data-back]")) { S.openG = null; render(); return; }
    const cg = e.target.closest(".conv[data-g]"); if (cg) { S.openG = cg.dataset.g; render(); if (innerWidth <= 860) requestAnimationFrame(() => { const t = body.querySelector(".thread"); if (t) t.scrollIntoView({ block: "start" }); }); return; }
    const cp = e.target.closest("[data-copy]");
    if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast("Link copied"); } catch (err) { toast("Couldn't copy"); } return; }
    const row = e.target.closest(".ev-row[data-id], .ev-msg[data-id]"); if (!row) return;
    const d = (S.docs || []).find((x) => x.id === row.dataset.id); if (!d) return;
    if (S.sel) { if (S.sel.has(d.id)) S.sel.delete(d.id); else S.sel.add(d.id); render(); return; }
    if (e.target.closest("a.ev-url")) return;   // let the link open normally
    openDetail(S.ctx, { kind: d.type === "link" ? "link" : "text", time: d.time, pkg: d.pkg,
      app: APP_NAMES[d.pkg] || d.pkg, text: d.text, url: d.url, category: d.category, conv: d.conv || profileOf(d), dir: d.dir, id: d.id });
  };
  paintBar();
}

function paintBar() {
  if (!S.sel) { removeSelectBar(S.el); return; }
  const n = S.sel.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "star", label: icon("star", 15, "fill") + " Mark", disabled: !n },
      { key: "unstar", label: icon("star", 15) + " Unmark", disabled: !n }, { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: async (a) => {
      const docs = S.docs || [];
      if (a === "all") { const allOn = docs.length && docs.every((d) => S.sel.has(d.id)); docs.forEach((d) => allOn ? S.sel.delete(d.id) : S.sel.add(d.id)); render(); return; }
      const picked = docs.filter((d) => S.sel.has(d.id));
      if (a === "star" || a === "unstar") {
        const v = a === "star";
        busy(true, v ? "Updating…" : "Updating…");
        try { await Promise.all(picked.map((d) => setEventImportant(S.ctx.dev, d.id, v).then(() => { d.important = v; }))); toast((v ? "Marked " : "Unmarked ") + picked.length); }
        catch (err) { toast(err.message); }
        finally { busy(false); }
        S.sel = new Set(); render(); return;
      }
      const imp = picked.filter((d) => d.important).length;
      if (!(await confirmBox({ title: "Delete " + (picked.length - imp) + " item" + (picked.length - imp === 1 ? "" : "s") + "?",
        message: "They go to the recycle bin (restorable for 7 days)." + (imp ? " " + imp + " marked ⭐ will be kept." : ""), okText: "Delete" }))) return;
      busy(true, "Deleting…");
      try {
        const r = await binEvents(S.ctx.dev, picked);
        const ids = new Set(picked.filter((d) => !d.important).map((d) => d.id));
        [...S.ctx.cache.keys()].filter((k) => k.startsWith("events")).forEach((k) => { const c = S.ctx.cache.get(k); if (c && c.docs) c.docs = c.docs.filter((d) => !ids.has(d.id)); });
        toast("Moved " + r.deleted + " to the recycle bin" + (r.kept ? " · " + r.kept + " ⭐ kept" : ""));
      } catch (err) { toast("Delete failed: " + err.message); }
      finally { busy(false); }
      S.sel = null; render();
    },
  });
}

// Scan the events collection and permanently delete captures from non-social/non-browser apps
// (system UI, launcher, keyboard, clock…) to free space. Capped so it never runs the read quota dry.
async function cleanupNoise() {
  const btn = $("#evClean", S.el); if (!btn || btn.disabled) return;
  btn.disabled = true; btn.textContent = "Scanning…";
  const victims = []; let cur = null, scanned = 0;
  try {
    const pager = {};
    for (;;) {
      const page = await eventsPage(S.ctx.dev, pager, 500);
      page.forEach((d) => { scanned++; if (!isTrackedApp(d.pkg)) victims.push(d.id); });
      if (pager.all || scanned >= 10000) break;
    }
  } catch (e) { toast("Scan failed: " + e.message); btn.disabled = false; btn.textContent = "🧹 Clean up"; return; }
  if (!victims.length) { toast("Nothing to clean — all captures are from social apps or browsers."); btn.disabled = false; btn.textContent = "🧹 Clean up"; return; }
  if (!(await confirmBox({ title: "Delete " + victims.length + " system-app entr" + (victims.length === 1 ? "y" : "ies") + "?",
    message: "Taps and text from system UI, launcher, keyboard, clock and the like — not social apps or browsers. Permanently removed to free space." + (scanned >= 10000 ? " (Checked the newest 10,000; run again for older ones.)" : ""), okText: "Delete" }))) {
    btn.disabled = false; btn.textContent = "🧹 Clean up"; return;
  }
  btn.textContent = "Deleting…";
  try { await purgeEvents(S.ctx.dev, victims); toast("Removed " + victims.length + " noise entr" + (victims.length === 1 ? "y" : "ies")); }
  catch (e) { toast("Delete failed: " + e.message); }
  [...S.ctx.cache.keys()].filter((k) => k.startsWith("events")).forEach((k) => S.ctx.cache.delete(k));
  $("#evBody", S.el).innerHTML = loading("Loading…");
  try { await ensureData(); } catch (e) {}
  btn.disabled = false; btn.textContent = "🧹 Clean up"; render();
}

export function unmount() { document.querySelectorAll(".modal, .lb").forEach((x) => x.remove()); S = null; }

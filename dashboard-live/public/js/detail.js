// Shared "full info" popup. Tap any link, text line, voice note, video or chat message and see
import { shotsRange } from "./shotstore.js";
// WHO it involved, WHOM it was with, exactly WHEN, the conversation around that moment, any calls,
// and the screenshots captured at the same time. Everything is correlated client-side by time + app
// across the collections the phone already writes (notifications / events / screens / calls), so it
// needs no app update. Where the source genuinely doesn't record a sender (a loose link, a media
// file), the conversation is MATCHED BY TIME and labelled as such rather than guessed silently.
import { db, sub, doc, getDoc, getDocs, query, where, orderBy, limit } from "./fb.js";
import { eventsRange } from "./evstore.js";
import {
  $, esc, h, sheet, loading, errorBox, toast, fmtDateTime, fmtTimeSec, fmtDay, fmtBytes,
  appEmoji, APP_NAMES, notifConv, isOutgoing, isNotifNoise, fullSrc, thumbSrc, imageLightbox,
  cldMediaLow, cldMediaOrig,
} from "./util.js";

const WINDOW = 3 * 60 * 1000;       // how far on each side counts as "around this moment"
const SHOT_WINDOW = 5 * 60 * 1000;  // screenshots fire on their own cadence — look a little wider

// Media folder labels carry no package; map the known ones so a WhatsApp/Telegram voice note can be
// lined up with that app's chat notifications. null = no app to match against (e.g. a call recorder).
const LABEL_PKG = {
  "WhatsApp": "com.whatsapp", "WhatsApp Business": "com.whatsapp.w4b", "WA Business": "com.whatsapp.w4b",
  "Telegram": "org.telegram.messenger", "JemRec call recording": null,
};

// Known deep-link schemes so an opened link lands in the native app when the dashboard is viewed on a
// phone that has it (desktop browsers ignore the scheme and fall back to the https link).
function appLink(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : "https://" + url);
    const host = u.hostname.replace(/^www\./, ""), path = u.pathname + u.search;
    if (/(^|\.)instagram\.com$/.test(host)) return "instagram://" + path.replace(/^\//, "");
    if (/(^|\.)youtube\.com$/.test(host) || host === "youtu.be") return "vnd.youtube:" + (u.searchParams.get("v") || u.pathname.slice(1));
    if (/(^|\.)twitter\.com$/.test(host) || /(^|\.)x\.com$/.test(host)) return "twitter://" + path.replace(/^\//, "");
    if (/(^|\.)facebook\.com$/.test(host)) return "fb://facewebmodal/f?href=" + encodeURIComponent(u.href);
    if (/(^|\.)tiktok\.com$/.test(host)) return "snssdk1233://" + path.replace(/^\//, "");
    if (/(^|\.)wa\.me$/.test(host) || /(^|\.)whatsapp\.com$/.test(host)) return "whatsapp://" + path.replace(/^\//, "");
  } catch (e) {}
  return "";
}

function itemPkg(item) {
  if (item.pkg) return item.pkg;
  if (item.app && Object.prototype.hasOwnProperty.call(LABEL_PKG, item.app)) return LABEL_PKG[item.app];
  const hit = Object.entries(APP_NAMES).find(([, n]) => n.toLowerCase() === String(item.app || "").toLowerCase());
  return hit ? hit[0] : null;
}
const appLabel = (item, pkg) => item.app || APP_NAMES[pkg] || pkg || "Unknown";

async function near(dev, coll, t, w) {
  if (coll === "events") return (await eventsRange(dev, t - w, t + w, 200).catch(() => [])).slice(0, 100).reverse();
  if (coll === "screens") return (await shotsRange(dev, t - w, t + w, 200).catch(() => [])).slice(0, 100);
  try {
    const snap = await getDocs(query(sub(dev, coll), where("time", ">=", t - w), where("time", "<", t + w), orderBy("time", "asc"), limit(100)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (e) { return []; }  // missing index / empty collection -> no context, not an error
}

/** item = { kind:'link'|'text'|'media'|'chat', time, pkg?, app?, text?, url?,
 *           sender?, dir?, conv?, group?, img?, mediaKind?, fileName?, sizeBytes?, category?, resolveBlob? } */
export async function openDetail(ctx, item) {
  const titleIc = { link: "🔗", text: "💬", media: item.mediaKind === "video" ? "🎬" : "🎧", chat: "💬" }[item.kind] || "ℹ️";
  const { el, close } = sheet(titleIc + " Details", loading("Gathering the full picture…"));
  try {
    const dev = ctx.dev, t = item.time || 0, pkg = itemPkg(item);
    const [notifs, events, shots, callLogs, appCalls] = await Promise.all([
      near(dev, "notifications", t, WINDOW), near(dev, "events", t, WINDOW), near(dev, "screens", t, SHOT_WINDOW),
      near(dev, "callLogs", t, WINDOW), near(dev, "appCalls", t, WINDOW),
    ]);
    const sameApp = (p) => !pkg || !p || p === pkg;
    const chatNf = notifs.filter((n) => !isNotifNoise(n) && sameApp(n.package));
    const evs = events.filter((e) => sameApp(e.pkg) && !(item.id && e.id === item.id));
    const sh = shots.filter((s) => sameApp(s.pkg));
    const calls = [
      ...callLogs.map((c) => ({ ...c, _call: true })),
      ...appCalls.filter((c) => sameApp(c.package)).map((c) => ({ ...c, _call: true, _app: true })),
    ];
    el.innerHTML = view(item, pkg, { chatNf, evs, sh, calls });
    wire(el, ctx, item, sh);
  } catch (e) { el.innerHTML = errorBox(e); }
  return close;
}

// ---- who / whom -------------------------------------------------------------------------------
function whoWhom(item, chatNf) {
  if (item.kind === "chat") {
    const out = isOutgoing({ dir: item.dir, package: item.pkg });
    const other = item.conv || "this chat";
    return out
      ? { from: "📱 Owner (this phone)", to: "👤 " + esc(other), note: "Sent by the phone's owner" }
      : { from: "👤 " + esc(item.sender || other), to: "📱 Owner (this phone)", note: "Received" };
  }
  // Prefer the conversation name captured on the event itself (real, read from the chat header).
  if (item.conv) return { conv: item.conv, matched: false };
  const nearest = chatNf.slice().sort((a, b) => Math.abs((a.time || 0) - item.time) - Math.abs((b.time || 0) - item.time))[0];
  if (nearest) {
    const c = notifConv(nearest);
    return { conv: c.conv, matched: true };
  }
  return null;
}

// ---- render -----------------------------------------------------------------------------------
function headContent(item) {
  if (item.kind === "link" && item.url) {
    const safe = /^https?:\/\//i.test(item.url) ? item.url : "https://" + item.url, deep = appLink(item.url);
    return '<a class="ev-url" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(item.url) + "</a>" +
      '<div class="dt-acts">' + (deep ? '<a class="small" href="' + esc(deep) + '">Open in app</a>' : "") +
      '<a class="small ghost" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer nofollow">Open in browser</a>' +
      '<button class="small ghost" data-copy="' + esc(item.url) + '">Copy link</button></div>';
  }
  if (item.kind === "media") {
    return '<div class="dt-file">' + esc(item.fileName || "file") + "</div>" +
      '<div class="dt-acts"><button class="small" data-act="play">▶ Play</button><button class="small ghost" data-act="dl">⤓ Download</button></div>' +
      '<div class="dt-player"></div>';
  }
  const txt = item.text || "(no text)";
  return '<div class="dt-text">' + esc(txt) + "</div>" +
    (item.img ? '<img class="dt-img" data-img="' + esc(item.img) + '" alt="photo">' : "");
}

function metaGrid(item, pkg, ww) {
  const rows = [];
  rows.push(["When", fmtDateTime(item.time || 0) + " · " + fmtTimeSec(item.time || 0)]);
  rows.push(["App", appEmoji(pkg) + " " + esc(appLabel(item, pkg))]);
  if (ww && ww.from) { rows.push(["From", ww.from]); rows.push(["To", ww.to]); }
  else if (ww && ww.conv) rows.push(["Conversation", "👤 " + esc(ww.conv) + (ww.matched ? ' <span class="dt-tag">matched by time</span>' : "")]);
  else if (item.kind !== "chat") rows.push(["Conversation", '<span class="muted">No chat found around this moment</span>']);
  // Captured direction (from the v1.37 bubble-position tagging), when the source recorded it.
  if (item.dir === "out") rows.push(["Direction", "➡ Sent by this phone"]);
  else if (item.dir === "in") rows.push(["Direction", "⬅ Received"]);
  if (item.kind === "media") {
    rows.push(["Type", item.mediaKind === "video" ? "🎬 Video" : "🎧 Audio"]);
    if (item.sizeBytes) rows.push(["Size", fmtBytes(item.sizeBytes)]);
  }
  if (item.category && item.category !== "other") rows.push(["Category", esc(item.category)]);
  return '<div class="dt-meta">' + rows.map(([k, v]) => '<div class="dt-k">' + esc(k) + '</div><div class="dt-v">' + v + "</div>").join("") + "</div>";
}

function timelineRow(x, item) {
  const self = item.id && x.id === item.id;
  if (x._kind === "nf") {
    const out = isOutgoing(x), who = x.group && !out && x.sender && x.sender !== "You" ? '<div class="who">' + esc(x.sender) + "</div>" : "";
    return '<div class="msg' + (out ? " out" : "") + (self ? " hl" : "") + '">' + who + esc(x.text || x.title || "") +
      '<div class="at">' + esc(fmtTimeSec(x.time || 0)) + "</div></div>";
  }
  if (x._kind === "ev") {
    const ic = x.type === "link" ? "🔗" : x.type === "tap" ? "👆" : "💬";
    return '<div class="dt-ev' + (self ? " hl" : "") + '">' + ic + " " + esc(x.url || x.text || "") + ' <span class="at">' + esc(fmtTimeSec(x.time || 0)) + "</span></div>";
  }
  const dir = x.type || x.direction || (x._app ? (x.media === "video" ? "video call" : "voice call") : "call");
  return '<div class="dt-ev">📞 ' + esc(dir) + (x.number ? " · " + esc(x.number) : x.contact ? " · " + esc(x.contact) : "") +
    ' <span class="at">' + esc(fmtTimeSec(x.time || 0)) + "</span></div>";
}

// Drop raw UI noise (durations like "9m", bare timestamps, nav button labels) from the context list.
const DT_DUR = /^\d+\s*(m|min|mins|h|hr|hrs|s|sec|secs|d|day|days|w)$/i;
const DT_NAV = /^(back|home|search|like|share|more|close|follow|following|send|send message|reply|comment|view|play|pause|save|edit|delete|next|done|cancel|ok)$/i;
const DT_UI = [/^select contacts?$/i, /^\d+ contacts?$/i, /^add up to \d+/i, /^new call link$/i, /^call a number$/i,
  /^new contact$/i, /^schedule call$/i, /^frequently contacted$/i, /^new group$/i, /^new broadcast$/i,
  /^new community$/i, /^communities$/i, /^message yourself$/i, /^linked devices$/i, /^starred messages$/i,
  /^type a message$/i, /^chats?$/i, /^calls?$/i, /^updates?$/i, /^contacts on whatsapp$/i, /^invite to whatsapp$/i,
  /^voice call$/i, /^video call$/i, /^tap to .+/i];
function dtJunk(x) {
  if (x._kind !== "ev") return false;
  const t = String(x.text || x.url || "").trim();
  if (!t) return true;
  if (x.type === "link") return false;
  return DT_DUR.test(t) || /^\d{1,2}:\d{2}/.test(t) || (x.type === "tap" && DT_NAV.test(t)) || DT_UI.some((re) => re.test(t)) || t.length < 2;
}

function view(item, pkg, { chatNf, evs, sh, calls }) {
  const ww = whoWhom(item, chatNf);
  const merged = [
    ...chatNf.map((x) => ({ ...x, _kind: "nf" })),
    ...evs.map((x) => ({ ...x, _kind: "ev" })),
    ...calls.map((x) => ({ ...x, _kind: "call" })),
  ].filter((x) => !dtJunk(x));
  if (item.kind === "chat" && item.id) merged.push({ ...item, package: item.pkg, _kind: "nf" });
  merged.sort((a, b) => (a.time || 0) - (b.time || 0));

  // Group the context into clear, labelled sections instead of one cryptic stream.
  const msgs = merged.filter((x) => x._kind === "nf" || (x._kind === "ev" && x.type === "message"));
  const links = merged.filter((x) => x._kind === "ev" && x.type === "link");
  const taps = merged.filter((x) => x._kind === "ev" && x.type === "tap");
  const callRows = merged.filter((x) => x._kind === "call");
  const section = (label, rows) => rows.length ? '<div class="dt-grp"><div class="dt-grp-h">' + label + ' <span class="muted small">' + rows.length + "</span></div>" +
    '<div class="dt-tl">' + rows.map((x) => timelineRow(x, item)).join("") + "</div></div>" : "";

  let html = '<div class="dt-head">' + headContent(item) + "</div>" + metaGrid(item, pkg, ww);
  html += '<h4 class="dt-sec">Around this moment</h4>';
  html += merged.length
    ? section("💬 Messages", msgs) + section("🔗 Links", links) + section("👆 Other taps", taps) + section("📞 Calls", callRows)
    : '<p class="muted small">Nothing else was captured within a few minutes of this.</p>';
  html += '<h4 class="dt-sec">Screenshots from this moment <span class="muted small">' + (sh.length ? sh.length : "none") + "</span></h4>";
  html += sh.length ? '<div class="dt-shots">' + sh.map((s) => '<div class="dt-shot" data-sid="' + esc(s.id) + '"><img loading="lazy" alt=""></div>').join("") + "</div>"
    : '<p class="muted small">No screenshots were captured close to this time.</p>';
  html += '<p class="muted small dt-foot">Sender/conversation for links, text and media is matched by time and app — it is the best available, not a guarantee. Chat messages carry a real sender.</p>';
  return html;
}

// ---- interactions -----------------------------------------------------------------------------
function wire(el, ctx, item, sh) {
  // screenshots: fill thumbs, open full on tap
  const shotById = new Map(sh.map((s) => [s.id, s]));
  el.querySelectorAll(".dt-shot").forEach((cell) => {
    const s = shotById.get(cell.dataset.sid), img = cell.firstElementChild, src = thumbSrc(s);
    if (src) img.src = src; else img.src = fullSrc(s);
    img.onerror = () => cell.replaceWith(h('<div class="dt-shot gone">🗑️</div>'));
    cell.onclick = async () => {
      let full = fullSrc(s);
      if (!full) {
        try { const d = await getDoc(doc(db, "devices", ctx.dev, "screenFull", s.id)); if (d.exists() && d.data().image) full = "data:image/" + (d.data().fmt || "webp") + ";base64," + d.data().image; } catch (e) {}
      }
      imageLightbox(full || thumbSrc(s), fmtDateTime(s.time || 0));
    };
  });
  // inline chat photo
  const pimg = el.querySelector(".dt-img[data-img]");
  if (pimg) loadNotifPhoto(ctx.dev, pimg);
  // copy / play / download
  el.onclick = async (e) => {
    const cp = e.target.closest("[data-copy]");
    if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast("Link copied"); } catch (err) { toast("Couldn't copy"); } return; }
    const btn = e.target.closest("[data-act]"); if (!btn) return;
    // Cloudinary file: stream the low-quality derivative, download the original — no blob needed.
    if (item.cldId) {
      if (btn.dataset.act === "dl") { const a = document.createElement("a"); a.href = cldMediaOrig(item); a.download = item.fileName || "media"; a.target = "_blank"; a.click(); return; }
      const p = el.querySelector(".dt-player");
      p.innerHTML = item.mediaKind === "video" ? '<video controls autoplay playsinline style="width:100%"></video>' : '<audio controls autoplay style="width:100%"></audio>';
      const v = p.firstElementChild; v.onerror = () => { v.onerror = null; v.src = cldMediaOrig(item); }; v.src = cldMediaLow(item);
      return;
    }
    if (!item.resolveBlob) return;
    btn.disabled = true; const label = btn.textContent; btn.textContent = "…";
    try {
      const blob = await item.resolveBlob(), url = URL.createObjectURL(blob);
      if (btn.dataset.act === "dl") { const a = document.createElement("a"); a.href = url; a.download = item.fileName || "media"; a.click(); }
      else {
        const p = el.querySelector(".dt-player");
        p.innerHTML = item.mediaKind === "video" ? '<video controls autoplay playsinline style="width:100%"></video>' : '<audio controls autoplay style="width:100%"></audio>';
        p.firstElementChild.src = url;
      }
    } catch (err) { toast("Couldn't load this file"); }
    btn.disabled = false; btn.textContent = label;
  };
}

const _photoCache = new Map();
async function loadNotifPhoto(dev, img) {
  const id = img.dataset.img;
  if (!_photoCache.has(id)) {
    _photoCache.set(id, getDoc(doc(db, "devices", dev, "notifImages", id))
      .then((d) => (d.exists() && d.data().image ? "data:image/" + (d.data().fmt || "jpeg") + ";base64," + d.data().image : ""))
      .catch(() => ""));
  }
  const src = await _photoCache.get(id);
  if (src) { img.src = src; img.onclick = () => imageLightbox(src); } else img.remove();
}

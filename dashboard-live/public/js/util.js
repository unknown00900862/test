// Shared helpers for every section.
import { icon } from "./icons.js";
import { pickDate } from "./ui.js";

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Build one element from an HTML string. */
export function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

// ---------- time ----------
export function timeAgo(ms) {
  if (!ms) return "never";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}
export const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const fmtTimeSec = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
export function fmtDay(ms) {
  const d = new Date(ms), t = new Date(), y = new Date(Date.now() - 86400000);
  if (d.toDateString() === t.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}
export const fmtDateTime = (ms) => fmtDay(ms) + ", " + fmtTime(ms);
export function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
export function startOfDay(ms = Date.now()) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }
export function fmtDur(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return m + "m " + String(s).padStart(2, "0") + "s";
  return Math.floor(m / 60) + "h " + (m % 60) + "m";
}
export function fmtMin(min) {
  min = Math.round(min || 0);
  return min < 60 ? min + " min" : Math.floor(min / 60) + " h " + (min % 60) + " min";
}
export const fmtBytes = (b) => (b || 0) >= 1048576 ? ((b / 1048576).toFixed(1) + " MB") : (Math.round((b || 0) / 1024) + " KB");

// ---------- people / apps ----------
const PALETTE = ["#e57373", "#f06292", "#ba68c8", "#9575cd", "#7986cb", "#64b5f6", "#4fc3f7", "#4dd0e1", "#4db6ac", "#81c784", "#aed581", "#ffb74d", "#ff8a65", "#a1887f"];
export function avatarColor(name) {
  let x = 0; for (const c of String(name || "?")) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[x % PALETTE.length];
}
export const initial = (name) => (String(name || "?").trim()[0] || "?").toUpperCase();
export function avatar(name, size = 36) {
  return '<span class="av" style="width:' + size + "px;height:" + size + "px;font-size:" + Math.round(size * 0.42) +
    "px;background:" + avatarColor(name) + '">' + esc(initial(name)) + "</span>";
}

const APP_EMOJI = {
  "com.whatsapp": "🟢", "com.whatsapp.w4b": "🟢", "org.telegram.messenger": "✈️", "com.instagram.android": "📸",
  "com.snapchat.android": "👻", "com.facebook.orca": "💬", "com.facebook.katana": "📘", "com.google.android.youtube": "▶️",
  "com.google.android.apps.messaging": "💬", "com.samsung.android.messaging": "💬", "com.discord": "🎮",
  "org.thoughtcrime.securesms": "🔵", "com.viber.voip": "🟣", "jp.naver.line.android": "🟩", "com.twitter.android": "🐦",
  "com.google.android.gm": "✉️", "com.android.chrome": "🌐",
};
export const appEmoji = (pkg) => APP_EMOJI[pkg] || "🔔";

export const CHAT_PKGS = new Set([
  "com.whatsapp", "com.whatsapp.w4b", "org.telegram.messenger", "org.thoughtcrime.securesms",
  "com.facebook.orca", "com.facebook.mlite", "jp.naver.line.android", "com.viber.voip",
  "com.imo.android.imoim", "com.imo.android.imoimbeta", "com.instagram.android",
  "com.snapchat.android", "com.google.android.apps.messaging", "com.samsung.android.messaging",
  "com.discord", "com.bsb.hike",
]);

// Apps worth capturing text/links from: social/messaging + browsers. Everything else (system UI,
// launcher, keyboard, clock, settings, games…) is default-phone noise we don't want in Links & text.
export const SOCIAL_BROWSER_PKGS = new Set([
  "com.whatsapp", "com.whatsapp.w4b", "org.telegram.messenger", "org.telegram.plus", "org.thoughtcrime.securesms",
  "com.facebook.orca", "com.facebook.mlite", "com.facebook.katana", "com.facebook.lite",
  "jp.naver.line.android", "com.viber.voip", "com.imo.android.imoim", "com.imo.android.imoimbeta",
  "com.instagram.android", "com.instagram.lite", "com.snapchat.android", "com.discord", "com.bsb.hike",
  "com.google.android.apps.messaging", "com.samsung.android.messaging", "com.android.mms",
  "com.twitter.android", "com.zhiliaoapp.musically", "com.ss.android.ugc.trill", "com.reddit.frontpage",
  "com.pinterest", "com.linkedin.android", "com.google.android.youtube", "com.tumblr", "com.tinder",
  "com.skype.raider", "com.microsoft.teams", "com.kakao.talk", "com.tencent.mm", "sg.bigo.live", "com.truecaller",
  // browsers
  "com.android.chrome", "com.chrome.beta", "com.chrome.dev", "com.brave.browser", "org.mozilla.firefox",
  "org.mozilla.focus", "com.microsoft.emmx", "com.opera.browser", "com.opera.mini.native", "com.opera.gx",
  "com.sec.android.app.sbrowser", "com.duckduckgo.mobile.android", "com.UCMobile.intl", "com.kiwibrowser.browser",
  "com.vivaldi.browser", "com.yandex.browser", "mark.via.gp",
]);
export const isTrackedApp = (pkg) => SOCIAL_BROWSER_PKGS.has(pkg);

/** Which chat a notification belongs to (new docs carry conv/sender; older ones only a title). */
export function notifConv(nf) {
  let conv = "", sender = "";
  if (nf.conv) { conv = nf.conv; sender = nf.sender || ""; }
  else {
    const t = String(nf.title || "").replace(/\s*\(\d+ (new )?messages?\)/i, "").trim();
    if (CHAT_PKGS.has(nf.package)) {
      let m = t.match(/^(.+?) @ (.+)$/);
      if (m) { conv = m[2].trim(); sender = m[1].trim(); }
      else if ((m = t.match(/^(.+?)\s*: (.+)$/))) { conv = m[1].trim(); sender = m[2].trim(); }
    }
    if (!conv) conv = t || nf.app || nf.package || "Unknown";
  }
  return { key: (nf.package || nf.app || "") + "|" + conv.toLowerCase(), conv, sender };
}
export function isNotifNoise(nf) {
  const tx = String(nf.text || "").trim(), ti = String(nf.title || "").trim();
  return /^\d+ (new )?messages?( from \d+ chats?)?$/i.test(tx) || /^checking for new messages/i.test(tx) ||
    /^updating messages/i.test(tx) || /^updating messages/i.test(ti) || /^.{0,40} is typing/i.test(tx);
}

/** Was this message sent BY the phone's owner? Snapchat posts its own system messages with no
 *  sender, which Android treats as "from you" - so Snapchat messages are always incoming. */
export const isOutgoing = (nf) => nf.dir === "out" && nf.package !== "com.snapchat.android";

export const APP_NAMES = {
  "com.whatsapp": "WhatsApp", "com.whatsapp.w4b": "WA Business", "org.telegram.messenger": "Telegram",
  "com.instagram.android": "Instagram", "com.snapchat.android": "Snapchat", "com.facebook.orca": "Messenger",
  "com.google.android.apps.messaging": "SMS", "com.samsung.android.messaging": "SMS", "com.discord": "Discord",
};

// ---------- images (every storage format the app has ever used) ----------
export const CLD = "https://res.cloudinary.com/isytujm2/image/upload/";
/** Small grid image. Cloudinary first; falls back to the older base64 formats. */
export function thumbSrc(s) {
  if (s.cldId) return CLD + "c_limit,w_240,q_auto,f_auto/" + s.cldId;
  if (s.thumbUrl) return s.thumbUrl;
  if (s.thumb) return "data:image/" + (s.thumbFmt || s.fmt || "webp") + ";base64," + s.thumb;
  if (s.image) return "data:image/" + (s.fmt || "jpeg") + ";base64," + s.image;
  return "";
}
/** Full image if it's directly addressable; "" means: fetch screenFull/{id}. */
export function fullSrc(s) {
  if (s.cldId) return s.cldUrl || (CLD + "q_auto,f_auto/" + s.cldId);
  if (s.fullUrl) return s.fullUrl;
  if (s.image) return "data:image/" + (s.fmt || "jpeg") + ";base64," + s.image;
  return "";
}
export function b64ToBytes(b64) {
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// ---------- audio / video (Cloudinary) ----------
// Audio is stored under Cloudinary's "video" resource type, so both share this delivery base.
export const CLDV = "https://res.cloudinary.com/isytujm2/video/upload/";
/** Low-bitrate derivative for fast in-dashboard playback (q_auto:low). "" if not a Cloudinary file. */
export const cldMediaLow = (m) => (m && m.cldId ? CLDV + "q_auto:low/" + m.cldId + (m.kind === "video" ? ".mp4" : ".mp3") : "");
/** Untouched original, for download. "" if not a Cloudinary file. */
export const cldMediaOrig = (m) => (m && m.cldId ? (m.cldUrl || CLDV + m.cldId) : "");

// ---------- ui ----------
let _toastT = null;
export function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(_toastT); _toastT = setTimeout(() => t.classList.remove("on"), 2600);
}
export const loading = (txt = "Loading…") => '<div class="loading"><span class="spin"></span>' + esc(txt) + "</div>";
export const empty = (icon, txt) => '<div class="empty"><div class="empty-ic">' + icon + "</div>" + esc(txt) + "</div>";
export const errorBox = (e) => '<div class="empty"><div class="empty-ic">⚠️</div>Couldn\'t load: ' + esc((e && e.message) || e) + "</div>";

// ---------- dialogs ----------
/** Confirm dialog -> Promise<boolean>. */
export function confirmBox({ title, message = "", okText = "OK", danger = true }) {
  return new Promise((resolve) => {
    const m = h('<div class="modal"><div class="sheet"><h3>' + esc(title) + '</h3><p class="muted">' + esc(message) + "</p>" +
      '<div class="sheet-btns"><button class="ghost" data-v="0">Cancel</button><button class="' + (danger ? "danger" : "primary") + '" data-v="1">' + esc(okText) + "</button></div></div></div>");
    m.onclick = (e) => { const v = e.target.dataset.v; if (v !== undefined || e.target === m) { m.remove(); resolve(v === "1"); } };
    document.body.appendChild(m);
    m.querySelector('[data-v="1"]').focus();
  });
}
/** Text prompt -> Promise<string|null> (null = cancelled). */
export function promptBox({ title, value = "", hint = "", okText = "Save" }) {
  return new Promise((resolve) => {
    const m = h('<div class="modal"><form class="sheet"><h3>' + esc(title) + "</h3>" + (hint ? '<p class="muted small">' + esc(hint) + "</p>" : "") +
      '<input class="sheet-in" maxlength="80"><div class="sheet-btns"><button type="button" class="ghost" data-v="0">Cancel</button><button class="primary" type="submit">' + esc(okText) + "</button></div></form></div>");
    const inp = m.querySelector("input"); inp.value = value;
    const done = (v) => { m.remove(); resolve(v); };
    m.querySelector("form").onsubmit = (e) => { e.preventDefault(); done(inp.value.trim()); };
    m.onclick = (e) => { if (e.target.dataset.v === "0" || e.target === m) done(null); };
    document.body.appendChild(m);
    inp.focus(); inp.select();
  });
}
/** Bottom-sheet panel with arbitrary content; returns {el, close}. */
export function sheet(title, bodyHtml) {
  const m = h('<div class="modal"><div class="sheet wide"><div class="sheet-h"><h3>' + esc(title) + '</h3><button class="ghost small sheet-x" data-x aria-label="Close">' + icon("x", 18) + '</button></div><div class="sheet-b"></div></div></div>');
  m.querySelector(".sheet-b").innerHTML = bodyHtml;
  const close = () => m.remove();
  m.onclick = (e) => { if (e.target === m || e.target.closest("[data-x]")) close(); };
  document.body.appendChild(m);
  return { el: m.querySelector(".sheet-b"), close };
}
/** Show one image full-screen in an in-page overlay. Works with data: URLs on mobile, where
 *  window.open("data:…") is blocked by the browser (that was the "can't open the photo" bug). */
export function imageLightbox(src, caption = "") {
  const lb = h('<div class="lb"><span class="spin"></span><img alt="">' +
    '<button class="lb-btn x" title="Close">' + icon("x", 20) + '</button>' +
    '<button class="lb-btn dl" title="Download">' + icon("download", 20) + '</button>' +
    '<div class="info"></div></div>');
  document.body.appendChild(lb);
  const img = lb.querySelector("img"), spin = lb.querySelector(".spin");
  lb.querySelector(".info").textContent = caption;
  img.onload = () => { spin.style.display = "none"; };
  img.onerror = () => { spin.style.display = "none"; lb.querySelector(".info").textContent = "Image couldn't be shown. " + caption; };
  img.src = src;
  const close = () => { document.removeEventListener("keydown", key); lb.remove(); };
  function key(e) { if (e.key === "Escape") close(); }
  document.addEventListener("keydown", key);
  lb.querySelector(".x").onclick = close;
  lb.addEventListener("click", (e) => { if (e.target === lb) close(); });
  lb.querySelector(".dl").onclick = async () => {
    try {
      const blob = await (await fetch(src)).blob();
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
      a.download = "photo_" + Date.now() + ".jpg"; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { toast("Couldn't download"); }
  };
  return close;
}

/** Sticky "N selected" bar with action buttons. actions: [{key, label, cls}] -> onAction(key). */
export function selectBar(host, { count, actions, onAction }) {
  let bar = host.querySelector(".selbar");
  if (!bar) { bar = h('<div class="selbar"></div>'); host.appendChild(bar); }
  bar.innerHTML = '<span class="selbar-n">' + count + " selected</span><span class=\"sp\"></span>" +
    actions.map((a) => '<button class="small ' + (a.cls || "") + '" data-a="' + a.key + '"' + (a.disabled ? " disabled" : "") + ">" + a.label + "</button>").join("");
  bar.onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) onAction(b.dataset.a); };
  return bar;
}
export function removeSelectBar(host) { const b = host && host.querySelector(".selbar"); if (b) b.remove(); }

// ---------- date filter (All / Today / Yesterday / any date) ----------
/** Renders date chips + a date picker into `el`. state = {k:"all"|"today"|"yest"|"date", d:"YYYY-MM-DD"}.
 *  Calls onChange(range|null) where range = {from, to} in ms. */
export function dateFilter(el, state, onChange) {
  const label = () => state.k === "date" && state.d
    ? new Date(state.d + "T12:00:00").toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "Pick a date";
  const paint = () => {
    el.innerHTML = [["all", "All dates"], ["today", "Today"], ["yest", "Yesterday"]].map(([k, l]) =>
      '<span class="chip' + (state.k === k ? " on" : "") + '" data-dk="' + k + '">' + l + "</span>").join("") +
      '<span class="chip' + (state.k === "date" ? " on" : "") + '" data-dk="pick">' + icon("calendar", 15) + " " + label() + "</span>";
  };
  paint();
  el.onclick = async (e) => {
    const c = e.target.closest("[data-dk]"); if (!c) return;
    if (c.dataset.dk === "pick") {
      let d = null;
      try { d = await pickDate(c, { value: state.d ? new Date(state.d + "T12:00:00") : null, maxDate: new Date() }); } catch (err) { toast(err.message); }
      if (!d) return;
      state.k = "date"; state.d = dayKey(d.getTime());
    } else state.k = c.dataset.dk;
    paint(); onChange(dateRange(state));
  };
}
export function dateRange(state) {
  const sod = startOfDay(), D = 86400000;
  if (state.k === "today") return { from: sod, to: sod + D };
  if (state.k === "yest") return { from: sod - D, to: sod };
  if (state.k === "date" && state.d) { const f = new Date(state.d + "T00:00:00").getTime(); return { from: f, to: f + D }; }
  return null;
}
export const rangeKey = (r) => (r ? r.from + "-" + r.to : "all");

// ---------- Leaflet map library (loaded only when a map is shown) ----------
let _leafletP = null;
export function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (!_leafletP) _leafletP = new Promise((res, rej) => {
    const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"; document.head.appendChild(css);
    const s = document.createElement("script"); s.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    s.onload = res; s.onerror = () => { _leafletP = null; rej(new Error("Map library failed to load")); };
    document.head.appendChild(s);
  });
  return _leafletP;
}

/** Normalise a phone number to its last 10 digits for matching. */
export const numKey = (n) => String(n || "").replace(/\D/g, "").slice(-10);

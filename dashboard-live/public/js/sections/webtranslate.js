// Browser — an in-dashboard reader browser built for reading novels/articles (no APK / no capture).
//
// Honest, by browser-security design:
//  • Not a live interactive browser: pages are fetched through the free Jina reader (r.jina.ai,
//    CORS-open, no key) and shown as clean, AD-FREE text + pictures. Great for search, articles and
//    novels; login/video sites need a real tab (the ⤢ button).
//  • Because we re-render the content as our OWN page, selecting/double-clicking works even on sites
//    that block it, and translation works even where Google Translate is blocked.
//  • Reading mode: distraction-free layout. Read aloud: hear the page (or one paragraph) in the
//    language you pick, with Play / Pause / Stop (browser's built-in speech — free). Scene art:
//    opens a novel → auto-draws its key situations as realistic, Indian-context images inline.
//  • Translate tool (text / Tenglish / slang) + engine + toggles live under Settings (⚙).
//
// AI (translate + images) uses the parent's own free Google Gemini key — the same opt-in key the
// Summary / Chats AI use, stored only in this browser. Images cache in IndexedDB (this browser only).
import { $, $$, esc, h, toast, loading, busy, sheet } from "../util.js";
import { icon } from "../icons.js";
import { ensureKey, geminiText, geminiImage, hasKey, forgetKey } from "../ai.js";
import { sub, getDocs, deleteDoc, doc } from "../fb.js";

const ENGINES = [
  ["google", "Google", "https://www.google.com/search?q="],
  ["bing", "Bing", "https://www.bing.com/search?q="],
  ["ddg", "DuckDuckGo", "https://duckduckgo.com/?q="],
  ["brave", "Brave", "https://search.brave.com/search?q="],
  ["wikipedia", "Wikipedia", "https://en.wikipedia.org/w/index.php?search="],
];
const LANGS = [
  ["Telugu", "తెలుగు"], ["Hindi", "हिन्दी"], ["Tamil", "தமிழ்"], ["Kannada", "ಕನ್ನಡ"],
  ["Malayalam", "മലയാളം"], ["Marathi", "मराठी"], ["Bengali", "বাংলা"], ["Gujarati", "ગુજરાતી"],
  ["Punjabi", "ਪੰਜਾਬੀ"], ["Urdu", "اردو"], ["English", "English"],
];
const MODES = [["translate", "Translate"], ["tenglish", "Tenglish → script"], ["slang", "Explain slang / local meaning"]];
const LANG_BCP = { Telugu: "te", Hindi: "hi", Tamil: "ta", Kannada: "kn", Malayalam: "ml", Marathi: "mr", Bengali: "bn", Gujarati: "gu", Punjabi: "pa", Urdu: "ur", English: "en" };
const READER = "https://r.jina.ai/";
const JSEARCH = "https://s.jina.ai/?q=";
const PAGE_CAP = 12000;
const HIST_LS = "fsl_web_history", HIST_MAX = 40;
const LS = { engine: "fsl_web_engine", auto: "fsl_web_autoart", autoN: "fsl_web_auton", read: "fsl_web_readmode", lang: "fsl_web_lang", rate: "fsl_web_rate", voice: "fsl_web_voice", appear: "fsl_web_appear" };
const RATES = [[0.6, "Slower"], [0.8, "Slow"], [0.95, "Normal"], [1.15, "Fast"], [1.4, "Faster"]];
const APPEARS = [["", "Default"], ["sepia", "Sepia · eye comfort"], ["dark", "Dark"], ["light", "Light"]];

const AI_CONSENT =
  "This uses Google's free Gemini AI. The text you translate (or the page/paragraph you illustrate) " +
  "is sent to Google to do it. Use your own free Gemini key (from aistudio.google.com) — it is stored " +
  "only in this browser. Don't send anything you wouldn't want Google to see.";

let S = null;
const imgCache = new Map();        // scene images (session)
const trCache = new Map();         // read-aloud translations (session)
let VOICES = [];

// ---------------------------------------------------- persistent image cache (IndexedDB) ---
const IDB_NAME = "fsl_web_img", IDB_STORE = "img";
let _idb = null;
function idb() {
  if (_idb) return _idb;
  _idb = new Promise((res, rej) => {
    let r; try { r = indexedDB.open(IDB_NAME, 1); } catch (e) { rej(e); return; }
    r.onupgradeneeded = () => { const s = r.result.createObjectStore(IDB_STORE, { keyPath: "k" }); s.createIndex("at", "at"); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return _idb;
}
async function idbGet(k) {
  try { const d = await idb(); return await new Promise((res) => { const q = d.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(k); q.onsuccess = () => res(q.result ? q.result.v : null); q.onerror = () => res(null); }); }
  catch (e) { return null; }
}
async function idbPut(k, v) { try { const d = await idb(); d.transaction(IDB_STORE, "readwrite").objectStore(IDB_STORE).put({ k, v, at: Date.now() }); } catch (e) {} }
async function idbPrune(max) {
  try {
    const d = await idb(); const st = d.transaction(IDB_STORE, "readwrite").objectStore(IDB_STORE);
    const cnt = await new Promise((r) => { const q = st.count(); q.onsuccess = () => r(q.result); q.onerror = () => r(0); });
    if (cnt <= max) return;
    let toDel = cnt - max;
    await new Promise((res) => { const c = st.index("at").openCursor(); c.onsuccess = (e) => { const cur = e.target.result; if (cur && toDel > 0) { cur.delete(); toDel--; cur.continue(); } else res(); }; c.onerror = () => res(); });
  } catch (e) {}
}
async function shrinkImage(dataUrl, max = 760, q = 0.82) {
  try {
    const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = dataUrl; });
    const sc = Math.min(1, max / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * sc)), hh = Math.max(1, Math.round(img.height * sc));
    const c = document.createElement("canvas"); c.width = w; c.height = hh; c.getContext("2d").drawImage(img, 0, 0, w, hh);
    return c.toDataURL("image/jpeg", q);
  } catch (e) { return dataUrl; }
}

// ---------------------------------------------------------------- helpers ---
const looksLikeUrl = (s) => /^https?:\/\//i.test(s) || /^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(s.trim());
const normUrl = (s) => (/^https?:\/\//i.test(s) ? s.trim() : "https://" + s.trim());
const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : /^\/\//.test(u) ? "https:" + u : "");
const engineUrl = () => (ENGINES.find((e) => e[0] === S.engine) || ENGINES[0])[2];
function hash(s) { let x = 5381; for (const c of String(s)) x = (x * 33 + c.charCodeAt(0)) >>> 0; return x.toString(36); }
const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
function prettyHost(u) { try { const x = new URL(u); return x.hostname.replace(/^www\./, "") + (x.pathname.length > 1 ? " › " + x.pathname.split("/").filter(Boolean).slice(0, 2).join(" › ") : ""); } catch (e) { return u; } }
function parseJsonLoose(t) { let s = String(t || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim(); const a = s.indexOf("{"), b = s.lastIndexOf("}"); if (a >= 0 && b > a) s = s.slice(a, b + 1); try { return JSON.parse(s); } catch (e) { return null; } }
function parseJsonArray(t) { let s = String(t || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim(); const a = s.indexOf("["), b = s.lastIndexOf("]"); if (a >= 0 && b > a) s = s.slice(a, b + 1); try { const j = JSON.parse(s); return Array.isArray(j) ? j : []; } catch (e) { return []; } }
/** Which script dominates text → a language code, so we only translate when we actually must. */
function scriptOf(t) {
  const s = String(t || "");
  const has = (lo, hi) => { for (const c of s) { const o = c.codePointAt(0); if (o >= lo && o <= hi) return true; } return false; };
  if (has(0x0c00, 0x0c7f)) return "te"; if (has(0x0900, 0x097f)) return "hi"; if (has(0x0b80, 0x0bff)) return "ta";
  if (has(0x0c80, 0x0cff)) return "kn"; if (has(0x0d00, 0x0d7f)) return "ml"; if (has(0x0980, 0x09ff)) return "bn";
  if (has(0x0a80, 0x0aff)) return "gu"; if (has(0x0a00, 0x0a7f)) return "pa"; if (has(0x0600, 0x06ff)) return "ur";
  return "en";
}
const needsTranslate = (text, lang) => scriptOf(text) !== (LANG_BCP[lang] || "en");

// ---------------------------------------------------------------- history ---
function loadHistory() { try { return JSON.parse(localStorage.getItem(HIST_LS) || "[]"); } catch (e) { return []; } }
function saveHistory(l) { try { localStorage.setItem(HIST_LS, JSON.stringify(l.slice(0, HIST_MAX))); } catch (e) {} }
function pushHistory(entry) {
  const l = loadHistory().filter((x) => !(x.type === entry.type && (x.url || x.q) === (entry.url || entry.q)));
  l.unshift({ ...entry, at: Date.now() }); saveHistory(l);
}
function histChips() {
  const l = loadHistory();
  if (!l.length) return '<p class="muted small">Your searches and pages read are saved only in this browser.</p>';
  return '<div class="wb-recent">' + l.slice(0, 12).map((x) =>
    '<button class="wb-rec" data-h="' + esc(x.url || "") + '" data-q="' + esc(x.q || "") + '">' +
    (x.type === "page" ? icon("globe", 14) : icon("refresh", 14)) + "<span>" + esc((x.title || x.q || x.url || "").slice(0, 44)) + "</span></button>").join("") + "</div>";
}
async function deleteAllHistory() {
  const { confirmBox } = await import("../util.js");
  if (!(await confirmBox({ title: "Delete all browsing history?", okText: "Delete everything", danger: true, permanent: false,
    message: "Removes every search and page you opened here, permanently. It is saved only in this browser; this also sweeps the database as a safety net." }))) return;
  busy(true, "Deleting history…");
  try {
    localStorage.removeItem(HIST_LS);
    if (S.dev) { try { const snap = await getDocs(sub(S.dev, "webHistory")); await Promise.all(snap.docs.map((d) => deleteDoc(doc(sub(S.dev, "webHistory"), d.id)))); } catch (e) {} }
    toast("History deleted");
    if (!S.hist.length || S.hi < 0) renderStart();
  } finally { busy(false); }
}

// ------------------------------------------------- markdown → safe HTML -----
function inlineMd(text) {
  const imgs = [], links = [];
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, alt, src) => { imgs.push({ alt, src }); return "\u0001I" + (imgs.length - 1) + "\u0001"; });
  text = text.replace(/\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, t, href) => { links.push({ t, href }); return "\u0001L" + (links.length - 1) + "\u0001"; });
  let out = esc(text).replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|[^_])__([^_]+)__/g, "$1<b>$2</b>");
  out = out.replace(/\u0001I(\d+)\u0001/g, (m, i) => { const s = safeUrl(imgs[i].src); return s ? '<img class="wt-img" loading="lazy" decoding="async" alt="' + esc(imgs[i].alt) + '" src="' + esc(s) + '">' : ""; });
  out = out.replace(/\u0001L(\d+)\u0001/g, (m, i) => { const u = safeUrl(links[i].href), t = esc(links[i].t) || esc(links[i].href); return u ? '<a class="wt-link" data-inurl="' + esc(u) + '" href="' + esc(u) + '" target="_blank" rel="noopener">' + t + "</a>" : t; });
  return out;
}
function renderMarkdown(md) {
  const blocks = md.replace(/\r/g, "").split(/\n{2,}/);
  const out = [];
  for (const raw of blocks) {
    const b = raw.trim(); if (!b) continue;
    const hm = b.match(/^(#{1,6})\s+(.*)$/);
    if (hm) { out.push('<h3 class="wt-h">' + inlineMd(hm[2]) + "</h3>"); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(b)) { out.push('<hr class="wt-hr">'); continue; }
    const only = b.match(/^!\[([^\]]*)\]\(([^)\s]+)[^)]*\)$/);
    if (only) { const s = safeUrl(only[2]); if (s) out.push('<img class="wt-img wt-fig" loading="lazy" decoding="async" alt="' + esc(only[1]) + '" src="' + esc(s) + '">'); continue; }
    if (/^>\s?/.test(b)) { out.push('<blockquote class="wt-q">' + inlineMd(b.replace(/^>\s?/gm, "")) + "</blockquote>"); continue; }
    const inner = inlineMd(b).replace(/\n/g, "<br>");
    const long = b.replace(/\s+/g, " ").length > 40 && /[A-Za-zऀ-ൿ]/.test(b);
    const tools = long
      ? '<div class="wt-ptools"><button class="wt-pbtn" data-pic title="Draw this scene with AI">' + icon("image", 14) + "</button>" +
        '<button class="wt-pbtn" data-ptr title="Translate this paragraph">' + icon("globe", 14) + "</button>" +
        '<button class="wt-pbtn" data-say title="Read this paragraph aloud">' + icon("volume", 14) + "</button></div>"
      : "";
    out.push('<div class="wt-para"' + (long ? ' data-read="1"' : "") + ">" + tools + '<div class="wt-ptext">' + inner + '</div><div class="wt-pextra"></div></div>');
  }
  return out.join("");
}
function parseReader(txt) {
  let title = ""; const tM = txt.match(/^Title:\s*(.+)$/m); if (tM) title = tM[1].trim();
  const i = txt.indexOf("Markdown Content:");
  return { title, body: (i >= 0 ? txt.slice(i + "Markdown Content:".length) : txt).trim() };
}
async function fetchReader(url) {
  const res = await fetch(READER + url, { headers: { Accept: "text/plain", "X-Return-Format": "markdown" } });
  if (!res.ok) throw new Error("reader " + res.status);
  const txt = (await res.text()).trim(); if (!txt) throw new Error("empty");
  return parseReader(txt);
}

// ---------------------------------------------------------------- shell -----
function shell() {
  return (
    '<div class="card wb-card">' +
    '<div class="wb-nav">' +
    '<button class="wb-ic" id="wbBack" title="Back" disabled>' + icon("left", 18) + "</button>" +
    '<button class="wb-ic" id="wbFwd" title="Forward" disabled>' + icon("right", 18) + "</button>" +
    '<button class="wb-ic" id="wbReload" title="Reload">' + icon("refresh", 17) + "</button>" +
    '<button class="wb-ic" id="wbHome" title="Home">' + icon("home", 18) + "</button>" +
    '<select id="wbEngine" class="wb-engine" aria-label="Search engine">' + ENGINES.map(([k, l]) => '<option value="' + k + '"' + (S.engine === k ? " selected" : "") + ">" + esc(l) + "</option>").join("") + "</select>" +
    '<input type="search" id="wbAddr" class="wb-addr" placeholder="Search ' + esc((ENGINES.find((e) => e[0] === S.engine) || ENGINES[0])[1]) + ', or type a web address…" autocomplete="off">' +
    '<button class="primary wb-go" id="wbSearch">Search</button>' +
    '<button class="wb-ic" id="wbOpenTab" title="Open in a real browser tab">' + icon("external", 17) + "</button>" +
    '<button class="wb-ic" id="wbSettings" title="Settings">' + icon("settings", 18) + "</button>" +
    "</div>" +
    '<div class="wb-sub hidden" id="wbSub"></div>' +
    '<div class="wb-view" id="wtView"></div>' +
    "</div>"
  );
}
function applyAppear() { const v = $("#wtView"); if (!v) return; ["sepia", "dark", "light"].forEach((a) => v.classList.toggle("wb-ap-" + a, S.appear === a)); }
function renderStart() {
  S.curUrl = ""; setSub(null);
  $("#wtView").className = "wb-view"; applyAppear();
  $("#wtView").innerHTML = '<div class="wb-start"><div class="wb-start-ic">' + icon("book", 38) + "</div>" +
    "<h3>Search or open a page to read</h3>" +
    '<p class="muted small">Novels and articles open here clean and <b>ad-free</b>. Translate them, hear them read aloud in your language, and auto-add realistic AI scene pictures as you read.</p>' +
    '<div class="wb-recentwrap"><div class="wb-recenth"><span class="muted small">Recent</span>' +
    '<button class="ghost small danger-t" id="wbClearHist">' + icon("trash", 14) + " Clear history</button></div>" +
    histChips() + "</div></div>";
  const ch = $("#wbClearHist"); if (ch) ch.onclick = deleteAllHistory;
}

// ---------------------------------------------------------------- nav -------
function updateNavButtons() {
  const b = $("#wbBack"), f = $("#wbFwd");
  if (b) b.disabled = S.hi <= 0; if (f) f.disabled = S.hi >= S.hist.length - 1;
}
function pushEntry(e) { S.hist = S.hist.slice(0, S.hi + 1); S.hist.push(e); S.hi = S.hist.length - 1; }
function renderEntry(e) {
  stopTTS();
  if (e.type === "search") renderSearch(e.q); else loadPage(e.url);
  updateNavButtons();
}
function navTo(e) { pushEntry(e); renderEntry(e); }
function navBack() { if (S.hi > 0) { S.hi--; renderEntry(S.hist[S.hi]); updateNavButtons(); } }
function navFwd() { if (S.hi < S.hist.length - 1) { S.hi++; renderEntry(S.hist[S.hi]); updateNavButtons(); } }
function goFromAddr() {
  const q = $("#wbAddr").value.trim(); if (!q) return;
  if (looksLikeUrl(q) && !/\s/.test(q)) navTo({ type: "page", url: normUrl(q) });
  else navTo({ type: "search", q });
}

// ---------------------------------------------------------------- search ----
function decodeUddg(u) { const m = u.match(/[?&](?:uddg|u)=([^&]+)/); if (m) { try { return decodeURIComponent(m[1]); } catch (e) {} } return u; }
function parseJinaSearch(txt) {
  const out = []; let cur = null;
  for (const line of txt.split("\n")) {
    const m = line.match(/^\s*\[?\d*\]?\s*(Title|URL Source|Description):\s*(.*)$/);
    if (!m) continue;
    const f = m[1], v = m[2].trim();
    if (f === "Title") { if (cur) out.push(cur); cur = { title: v, url: "", snippet: "" }; }
    else if (f === "URL Source" && cur) cur.url = v;
    else if (f === "Description" && cur) cur.snippet = v;
  }
  if (cur) out.push(cur);
  return out.filter((r) => r.title && /^https?:/.test(r.url));
}
function parseDdg(md) {
  const out = [], lines = md.split("\n"), seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/); if (!m) continue;
    if (/!\[/.test(m[1])) continue;                                   // image link, not a result title
    const url = decodeUddg(m[2]); if (/duckduckgo\.com|duck\.co|\.ico(\?|$)/i.test(url)) continue;
    const title = m[1].replace(/\*+/g, "").trim(); if (title.length < 2) continue;
    if (seen.has(url)) continue; seen.add(url);                        // same result appears twice (title + favicon)
    let snip = "";
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) { const t = lines[j].trim(); if (!t) continue; if (/^\[|\]\(https?:/.test(t)) break; snip += (snip ? " " : "") + t; if (snip.length > 80) break; }
    out.push({ title, url, snippet: snip.replace(/\*+/g, "").slice(0, 220) });
    if (out.length >= 16) break;
  }
  return out;
}
// Bing wraps every result URL in a /ck/a?u=a1<base64> redirect; decode it back to the real link.
function decodeBing(u) {
  const m = u.match(/[?&]u=a1([^&]+)/); if (!m) return u;
  try { let b = m[1].replace(/-/g, "+").replace(/_/g, "/"); while (b.length % 4) b += "="; return decodeURIComponent(escape(atob(b))); } catch (e) { return u; }
}
function parseBing(md) {
  const out = [], lines = md.split("\n"), seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const lm = lines[i].match(/^#{1,3}\s*\[([^\]]+)\]\((https?:\/\/[^)]+)\)/);   // real results are headings
    if (!lm || /!\[/.test(lm[1])) continue;
    const url = decodeBing(lm[2]);
    if (!/^https?:/.test(url) || /bing\.com|microsoft\.com|msn\.com|go\.microsoft/i.test(url)) continue;
    const title = lm[1].replace(/\*+/g, "").trim(); if (title.length < 2) continue;
    if (seen.has(url)) continue; seen.add(url);
    let snip = "";
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) { const t = lines[j].trim(); if (!t) continue; if (/^#{1,3}\s*\[|^\[|\]\(https?:/.test(t)) break; snip += (snip ? " " : "") + t; if (snip.length > 80) break; }
    out.push({ title, url, snippet: snip.replace(/\*+/g, "").slice(0, 220) });
    if (out.length >= 16) break;
  }
  return out;
}
async function searchResults(q) {
  // Bing via the reader = reliable + a diverse Chrome-like mix (web + some video); real URLs decoded.
  try { const { body } = await fetchReader("https://www.bing.com/search?q=" + encodeURIComponent(q)); const l = parseBing(body); if (l.length >= 3) return l; } catch (e) {}
  // DuckDuckGo fallback (clean uddg= links, but its shared reader IP is sometimes rate-limited).
  try { const { body } = await fetchReader("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(q)); const l = parseDdg(body); if (l.length) return l; } catch (e) {}
  try { const res = await fetch(JSEARCH + encodeURIComponent(q), { headers: { Accept: "text/plain", "X-Respond-With": "no-content" } }); if (res.ok) { const l = parseJinaSearch(await res.text()); if (l.length) return l; } } catch (e) {}
  return [];
}
function paintResults(view, q, list) {
  view.innerHTML = '<div class="wb-results"><div class="muted small wb-reshead">Results for “' + esc(q) + "”</div>" +
    list.map((r) => '<div class="wb-res"><div class="wb-res-u">' + esc(prettyHost(r.url)) + "</div>" +
      '<a class="wb-res-t" data-inurl="' + esc(r.url) + '" href="' + esc(r.url) + '" target="_blank" rel="noopener">' + esc(r.title) + "</a>" +
      (r.snippet ? '<div class="wb-res-s">' + esc(r.snippet) + "</div>" : "") + "</div>").join("") + "</div>";
}
async function renderSearch(q) {
  $("#wbAddr").value = q; setSub(null);
  const view = $("#wtView"); view.className = "wb-view"; applyAppear();
  if (S.searchCache.has(q)) { paintResults(view, q, S.searchCache.get(q)); return; }   // instant on Back
  view.innerHTML = loading("Searching…");
  busy(true, "Searching…"); pushHistory({ type: "search", q, title: "Search: " + q });
  try {
    const list = await searchResults(q);
    if (!list.length) throw new Error("no results");
    S.searchCache.set(q, list);
    paintResults(view, q, list);
  } catch (e) {
    const eng = ENGINES.find((x) => x[0] === S.engine) || ENGINES[0];
    view.innerHTML = '<div class="wb-results"><p class="muted">Couldn\'t load clean results here. Open the search in a real tab:</p>' +
      '<div class="row-btns" style="margin-bottom:0"><button class="small" id="wbResTab">' + icon("external", 14) + " Open " + esc(eng[1]) + "</button></div></div>";
    const b = $("#wbResTab"); if (b) b.onclick = () => window.open(eng[2] + encodeURIComponent(q), "_blank", "noopener");
  } finally { busy(false); }
}

// ---------------------------------------------------------------- page ------
function showPage(url, title, body, pid) {
  S.pageText = body; S.curTitle = title;
  $("#wtView").innerHTML = '<div class="wt-doc">' + renderMarkdown(body) + "</div>";
  setSub(url, title);
  if (S.auto && hasKey()) runAutoIllustrate(pid, url);
}
async function loadPage(url) {
  url = normUrl(url); const pid = ++S.pageId; S.pageText = ""; S.curUrl = url; S.curTitle = url;
  const view = $("#wtView");
  view.className = "wb-view" + (S.readingMode ? " wb-reading" : ""); applyAppear();
  setSub(url, url);
  const cached = S.pageCache.get(url);
  if (cached) { showPage(url, cached.title, cached.body, pid); return; }   // instant on back/forward
  view.innerHTML = loading("Opening the page as clean text…");
  busy(true, "Opening page…");
  try {
    const { title, body } = await fetchReader(url);
    if (S.pageId !== pid) return;
    S.pageCache.set(url, { title: title || url, body });
    pushHistory({ type: "page", url, title: title || url });
    showPage(url, title || url, body, pid);
  } catch (e) {
    view.innerHTML = '<div class="wt-doc"><p class="muted">Couldn\'t read this page automatically (some sites block it). Open it in a browser tab instead.</p>' +
      '<div class="row-btns" style="margin-bottom:0"><button class="small" id="wbPgTab">' + icon("external", 14) + " Open in browser</button></div></div>";
    const b = $("#wbPgTab"); if (b) b.onclick = () => window.open(url, "_blank", "noopener");
  } finally { busy(false); }
}

// ---- page sub-toolbar (reading mode, translate, auto-art, read-aloud, lang) ----
function readControls() {
  const r = S.reading;
  if (!r) return '<button class="ghost small" id="wbPlay" title="Read this page aloud">' + icon("volume", 15) + " Read aloud</button>";
  const stop = '<button class="wb-ic sm" id="wbStop" title="Stop">' + icon("stop", 15) + "</button>";
  const mid = r.paused
    ? '<button class="wb-ic sm" id="wbResume" title="Resume">' + icon("play", 15) + "</button>"
    : '<button class="wb-ic sm" id="wbPause" title="Pause">' + icon("pause", 15) + "</button>";
  return '<span class="wb-readgrp"><span class="wb-reading-lbl">' + icon("volume", 14) + " Reading…</span>" + mid + stop + "</span>";
}
function setSub(url, title) {
  const subEl = $("#wbSub"); if (!subEl) return;
  if (!url) { subEl.classList.add("hidden"); subEl.innerHTML = ""; return; }
  subEl.classList.remove("hidden");
  subEl.innerHTML = '<span class="wb-title" title="' + esc(url) + '">' + esc((title || url).slice(0, 56)) + "</span><span class=\"sp\" style=\"flex:1\"></span>" +
    '<button class="chip' + (S.readingMode ? " on" : "") + '" id="wbReadMode" title="Distraction-free reading layout">' + icon("book", 14) + " Reading</button>" +
    '<span class="chip on" id="wbLang" title="Language for translate & read-aloud">' + icon("chevron", 14) + " " + esc(S.lang) + "</span>" +
    '<button class="ghost small" id="wbTr" title="Translate the whole page">' + icon("globe", 15) + " Translate</button>" +
    '<span class="chip' + (S.auto ? " on" : "") + '" id="wbAuto" title="Auto-draw the key scenes with AI">' + icon("image", 14) + " Auto-art</span>" +
    readControls() +
    '<button class="wb-ic sm" id="wbAppear" title="Reading look: dark / sepia (eye comfort) / light">' + icon("sun", 15) + "</button>" +
    '<button class="wb-ic sm" id="wbTab" title="Open in a real browser tab">' + icon("external", 15) + "</button>";
  wireSub();
}
function wireSub() {
  const rm = $("#wbReadMode"); if (rm) rm.onclick = () => { S.readingMode = !S.readingMode; localStorage.setItem(LS.read, S.readingMode ? "1" : "0"); $("#wtView").classList.toggle("wb-reading", S.readingMode); rm.classList.toggle("on", S.readingMode); };
  const lang = $("#wbLang"); if (lang) lang.onclick = () => { const i = LANGS.findIndex((l) => l[0] === S.lang); S.lang = LANGS[(i + 1) % LANGS.length][0]; localStorage.setItem(LS.lang, S.lang); lang.innerHTML = icon("chevron", 14) + " " + esc(S.lang); };
  const tr = $("#wbTr"); if (tr) tr.onclick = translatePage;
  const au = $("#wbAuto"); if (au) au.onclick = async () => { S.auto = !S.auto; localStorage.setItem(LS.auto, S.auto ? "1" : "0"); au.classList.toggle("on", S.auto); if (S.auto) { const k = hasKey() ? "x" : await ensureKey(AI_CONSENT); if (k) runAutoIllustrate(S.pageId); } };
  const ap = $("#wbAppear"); if (ap) ap.onclick = () => { const i = APPEARS.findIndex((a) => a[0] === S.appear); S.appear = APPEARS[(i + 1) % APPEARS.length][0]; localStorage.setItem(LS.appear, S.appear); applyAppear(); toast("Reading look: " + (APPEARS.find((a) => a[0] === S.appear) || ["", "Default"])[1]); };
  const tab = $("#wbTab"); if (tab) tab.onclick = () => { if (S.curUrl) window.open(S.curUrl, "_blank", "noopener"); };
  const play = $("#wbPlay"); if (play) play.onclick = () => readFrom(0);
  const pause = $("#wbPause"); if (pause) pause.onclick = pauseTTS;
  const resume = $("#wbResume"); if (resume) resume.onclick = resumeTTS;
  const stop = $("#wbStop"); if (stop) stop.onclick = stopTTS;
}

// ---------------------------------------------------------------- read aloud (TTS) ---
function loadVoices() { try { VOICES = window.speechSynthesis ? speechSynthesis.getVoices() || [] : []; } catch (e) { VOICES = []; } }
/** The voice the user explicitly picked in Settings, if it's still available. */
function chosenVoice() { if (!VOICES.length) loadVoices(); return S.voiceURI ? VOICES.find((v) => v.voiceURI === S.voiceURI) || null : null; }
// Names that signal a female voice (Google/MS Indian-language voices, and generic markers).
const FEMALE_RE = /female|woman|\bshe\b|heera|kalpana|aditi|raveena|swara|neerja|shruti|lekha|sapna|ananya|google.*(telugu|hindi|tamil|india)/i;
function pickVoice(code) {
  if (!VOICES.length) loadVoices();
  const c = (code || "en").toLowerCase();
  const matches = VOICES.filter((v) => v.lang && (v.lang.toLowerCase().startsWith(c + "-") || v.lang.toLowerCase() === c));
  return matches.find((v) => FEMALE_RE.test(v.name)) || matches[0] ||
    (c === "en" ? VOICES.find((v) => /^en/i.test(v.lang)) : null) || null;
}
/** Voice to actually use: the user's chosen one wins; otherwise match the reading language. */
function voiceFor() { return chosenVoice() || pickVoice(LANG_BCP[S.lang]); }
// --- online natural voice (Google TTS). Free, no key; may be blocked on some devices, so every
//     use falls back to the phone's own voice. Best for Telugu/Hindi where a device voice isn't installed. ---
const onlineLang = () => LANG_BCP[S.lang] || "en";
const googleTtsUrl = (text, tl) => "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=" + tl + "&q=" + encodeURIComponent(text);
function useOnline() {
  if (S.onlineBroken) return false;              // tried once, the device blocked it → stop trying
  if (S.voiceURI === "g") return true;           // explicitly chosen
  if (S.voiceURI) return false;                  // an explicit device voice is chosen
  return onlineLang() !== "en" && !pickVoice(onlineLang());   // Auto: only when no device voice for the language
}
function ttsChunks(text, max = 190) {
  const s = String(text).replace(/\s+/g, " ").trim(), out = [];
  let i = 0;
  while (i < s.length) {
    let end = Math.min(i + max, s.length);
    if (end < s.length) { const dot = s.lastIndexOf(".", end), sp = s.lastIndexOf(" ", end); end = dot > i + 40 ? dot + 1 : sp > i + 40 ? sp : end; }
    out.push(s.slice(i, end).trim()); i = end;
  }
  return out.filter(Boolean);
}
function playClip(url, tok) {
  return new Promise((resolve) => {
    let done = false; const fin = (v) => { if (done) return; done = true; S.audioResolve = null; S.audioEl = null; resolve(v); };
    const a = new Audio(); S.audioEl = a; S.audioResolve = () => fin(true);
    a.onended = () => fin(true); a.onerror = () => fin(false);
    a.playbackRate = S.rate || 1; a.src = url;
    const p = a.play(); if (p && p.catch) p.catch(() => fin(false));
    setTimeout(() => { if (!done && a.readyState < 2) fin(false); }, 6000);   // never loaded → fail → fall back
  });
}
async function speakOnline(text, tl, tok) {
  let any = false;
  for (const c of ttsChunks(text)) {
    if (tok !== S.readToken) return true;
    const ok = await playClip(googleTtsUrl(c, tl), tok);
    if (!ok) return any;         // first-chunk fail → false (caller uses device voice); later fail → stop
    any = true;
  }
  return true;
}
function speakDevice(text, tok) {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    const v = voiceFor(); if (v) u.voice = v; u.lang = v ? v.lang : (LANG_BCP[S.lang] || "en") + "-IN";
    u.rate = S.rate || 0.95;
    u.onend = () => resolve(); u.onerror = () => resolve();
    try { speechSynthesis.speak(u); } catch (e) { resolve(); }
  });
}
async function speakOne(text, tok) {
  if (useOnline()) {
    const ok = await speakOnline(text, onlineLang(), tok);
    if (ok || tok !== S.readToken) return;
    S.onlineBroken = true;       // device blocked the online audio → device voice from here on
  }
  if (window.speechSynthesis) await speakDevice(text, tok);
}
function testVoice() {
  stopTTS();
  const tok = ++S.readToken, sample = "This is how the reading voice will sound.";
  if (useOnline()) playClip(googleTtsUrl(sample, onlineLang()), tok).then((ok) => { if (!ok) { S.onlineBroken = true; if (window.speechSynthesis) speakDevice(sample, tok); } });
  else if (window.speechSynthesis) speakDevice(sample, tok);
  else toast("This browser has no text-to-speech");
}
async function ttsTranslate(text, lang) {
  const ck = lang + "|" + hash(text); if (trCache.has(ck)) return trCache.get(ck);
  const key = await ensureKey(AI_CONSENT); if (!key) return text;
  const t = await geminiText(key, "Translate into " + lang + ", natural everyday spoken language, meaning not word-by-word. Return ONLY the translation:\n\n\"\"\"\n" + text.slice(0, 2500) + "\n\"\"\"");
  const out = (t || text).trim(); trCache.set(ck, out); return out;
}
function paraList() { return $$("#wtView .wt-para[data-read]"); }
/** Split text into sentences (handles . ! ? and the Indic danda ।). */
function sentencesOf(t) {
  const s = String(t).replace(/\s+/g, " ").trim(); if (!s) return [];
  const m = s.match(/[^.!?।]+[.!?।]+(?:\s|$)|[^.!?।]+$/g);
  return m ? m.map((x) => x.trim()).filter(Boolean) : [s];
}
function clearReadHl() { $$("#wtView .wt-reading").forEach((p) => p.classList.remove("wt-reading")); $$("#wtView .wt-sent-on").forEach((s) => s.classList.remove("wt-sent-on")); }
/** Put a paragraph's original HTML (with its links) back after we replaced it with sentence spans. */
function restoreReadHTML() {
  const r = S.reading; if (!r) return;
  if (r.activePara) { const pt = r.activePara.querySelector(".wt-ptext"); if (pt && r.origHTML != null) pt.innerHTML = r.origHTML; r.activePara.classList.remove("wt-reading"); }
  r.activePara = null; r.origHTML = null;
}
function stopTTS() {
  restoreReadHTML();
  S.reading = null; S.readToken++;
  try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (e) {}
  if (S.audioEl) { try { S.audioEl.pause(); S.audioEl.src = ""; } catch (e) {} }
  if (S.audioResolve) { const r = S.audioResolve; S.audioResolve = null; r(); }
  clearReadHl(); const s = $("#wbSub"); if (s && !s.classList.contains("hidden") && S.curUrl) setSub(S.curUrl, S.curTitle);
}
function pauseTTS() { if (!S.reading) return; try { speechSynthesis.pause(); } catch (e) {} if (S.audioEl) { try { S.audioEl.pause(); } catch (e) {} } S.reading.paused = true; setSub(S.curUrl, S.curTitle); }
function resumeTTS() { if (!S.reading) return; try { speechSynthesis.resume(); } catch (e) {} if (S.audioEl) { try { S.audioEl.play(); } catch (e) {} } S.reading.paused = false; setSub(S.curUrl, S.curTitle); }
async function readFrom(startIdx) {
  if (!window.speechSynthesis && !useOnline()) { toast("This browser has no text-to-speech"); return; }
  const paras = paraList(); if (!paras.length) { toast("Nothing to read here"); return; }
  const pi = Math.max(0, Math.min(startIdx, paras.length - 1));
  if (needsTranslate(paras[pi].querySelector(".wt-ptext").textContent, S.lang) && !hasKey()) { const k = await ensureKey(AI_CONSENT); if (!k) return; }
  stopTTS();
  S.reading = { paras, pi, sents: [], si: 0, transl: null, activePara: null, origHTML: null, paused: false };
  const tok = ++S.readToken;
  if (!useOnline() && !voiceFor() && LANG_BCP[S.lang] !== "en") toast("No " + S.lang + " voice on this device — add one in the phone's Text-to-speech settings, or pick the online voice in Settings. Reading with the default voice.");
  setSub(S.curUrl, S.curTitle);
  speakPara(tok);
}
// Read paragraph by paragraph, but highlight the current SENTENCE. We replace the paragraph's HTML
// with sentence <span>s while it's being read (links drop briefly), then restore it afterwards.
async function speakPara(tok) {
  if (tok !== S.readToken || !S.reading) return;
  const r = S.reading;
  restoreReadHTML();
  if (r.pi >= r.paras.length) { stopTTS(); return; }
  const para = r.paras[r.pi], pt = para.querySelector(".wt-ptext");
  const plain = pt.textContent.trim().slice(0, 6000);
  if (!plain) { r.pi++; return speakPara(tok); }
  const sents = sentencesOf(plain);
  let transl = null;
  if (needsTranslate(plain, S.lang)) {
    try { const t = await ttsTranslate(plain, S.lang); if (tok !== S.readToken) return; const ts = sentencesOf(t); transl = ts.length === sents.length ? ts : [t]; } catch (e) { transl = null; }
  }
  r.activePara = para; r.origHTML = pt.innerHTML; r.sents = sents; r.transl = transl; r.si = 0;
  pt.innerHTML = sents.map((s, i) => '<span class="wt-sent" data-si="' + i + '">' + esc(s) + "</span>").join(" ");
  para.classList.add("wt-reading");
  try { para.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) {}
  speakSent(tok);
}
async function speakSent(tok) {
  if (tok !== S.readToken || !S.reading) return;
  const r = S.reading;
  if (r.si >= r.sents.length) { r.pi++; return speakPara(tok); }
  const pt = r.activePara && r.activePara.querySelector(".wt-ptext");
  let text;
  if (r.transl && r.transl.length === 1) {              // translation didn't line up → read whole para, light it all
    text = r.transl[0];
    if (pt) pt.querySelectorAll(".wt-sent").forEach((s) => s.classList.add("wt-sent-on"));
    r.si = r.sents.length;
  } else {
    if (pt) pt.querySelectorAll(".wt-sent").forEach((s) => s.classList.toggle("wt-sent-on", +s.dataset.si === r.si));
    text = r.transl ? r.transl[r.si] : r.sents[r.si];
  }
  await speakOne(text, tok);
  if (tok !== S.readToken) return;
  r.si++; speakSent(tok);
}

// ---------------------------------------------------------------- scene images ---
function scenePrompt(text) {
  return "Create a single photorealistic image that looks like a real photograph of this scene. " +
    "Realistic lighting, depth and detail — like a candid photo, not a cartoon or drawing. " +
    "No text, letters, captions or watermark anywhere in the image. " +
    "If people are shown, make them Indian; if it is a place, street, home or location, show a realistic Indian setting that fits the description. " +
    "Depict ONLY what is described here:\n\n" + text;
}
async function getSceneImage(apiKey, cacheKey, sceneText) {
  if (imgCache.has(cacheKey)) return imgCache.get(cacheKey);
  const cached = await idbGet(cacheKey); if (cached) { imgCache.set(cacheKey, cached); return cached; }
  let dataUrl = await geminiImage(apiKey, scenePrompt(sceneText));
  dataUrl = await shrinkImage(dataUrl);
  imgCache.set(cacheKey, dataUrl); idbPut(cacheKey, dataUrl); return dataUrl;
}
async function pictureParagraph(para) {
  const extra = para.querySelector(".wt-pextra");
  const text = para.querySelector(".wt-ptext").textContent.trim().slice(0, 900); if (!text) return;
  const key = await ensureKey(AI_CONSENT); if (!key) return;
  extra.innerHTML = loading("Drawing this scene…"); busy(true, "Drawing scene…");
  try {
    const dataUrl = await getSceneImage(key, "p:" + hash(text), text);
    extra.innerHTML = '<img class="wt-scene" src="' + esc(dataUrl) + '" alt="scene"><div class="muted small">AI illustration of this scene</div>';
  } catch (e) { extra.innerHTML = '<p class="muted small">Couldn\'t illustrate this part: ' + esc(e.message) + "</p>"; if (/40[13]|API key|invalid/i.test(e.message)) forgetKey(); }
  finally { busy(false); }
}
function findParaByAnchor(anchor) {
  const key = norm(anchor).slice(0, 48); if (key.length < 5) return null;
  return paraList().find((p) => norm(p.querySelector(".wt-ptext").textContent).includes(key)) || null;
}
async function analyzeScenes(key, pageText) {
  const prompt = "You are illustrating this story/article for Indian readers. From the text, choose up to " + S.autoN +
    " of the most vivid, DISTINCT situations, moments or locations that each deserve one picture. For each return:\n" +
    '  "anchor": a short EXACT quote (4 to 10 words) copied verbatim from the text, so I can find that paragraph;\n' +
    '  "img": one vivid sentence describing that scene for a photorealistic image, in a realistic Indian context where it fits.\n' +
    'Return ONLY a JSON array like [{"anchor":"...","img":"..."}].\n\nTEXT:\n"""\n' + pageText.slice(0, 8000) + '\n"""';
  return parseJsonArray(await geminiText(key, prompt)).filter((s) => s && s.anchor && s.img).slice(0, S.autoN);
}
async function runAutoIllustrate(pid, url) {
  if (S.autoRunning || !S.pageText) return;
  const key = await ensureKey(AI_CONSENT); if (!key) return;
  S.autoRunning = true; busy(true, "Illustrating scenes…");
  try {
    let scenes = url && S.sceneCache.get(url);                 // re-use analysis on revisit (no extra AI call)
    if (!scenes) { scenes = await analyzeScenes(key, S.pageText); if (url) S.sceneCache.set(url, scenes); }
    for (const sc of scenes) {
      if (!S || S.pageId !== pid) break;
      const para = findParaByAnchor(sc.anchor); if (!para) continue;
      const extra = para.querySelector(".wt-pextra");
      if (extra.querySelector(".wt-scene") || extra.querySelector(".spin")) continue;
      extra.innerHTML = loading("Drawing this scene…");
      try { const d = await getSceneImage(key, "sc:" + hash(sc.img), sc.img); if (!S || S.pageId !== pid) return; extra.innerHTML = '<img class="wt-scene" src="' + esc(d) + '" alt="scene"><div class="muted small">AI illustration of this scene</div>'; }
      catch (e) { extra.innerHTML = ""; }
    }
  } catch (e) {} finally { S && (S.autoRunning = false); busy(false); }
}
async function illustratePage() {
  const { confirmBox } = await import("../util.js");
  const paras = paraList(); const n = Math.min(S.autoN, paras.length); if (!n) { toast("Nothing to illustrate"); return; }
  if (!(await confirmBox({ title: "Illustrate this page?", danger: false, okText: "Draw " + n + " scenes", message: "AI draws " + n + " scenes (a few seconds each). Each paragraph also has its own picture button." }))) return;
  for (let i = 0; i < n; i++) await pictureParagraph(paras[i]);
}

// ---------------------------------------------------------------- translate page/para ---
async function translatePage() {
  if (!S.pageText) { toast("Open a page first"); return; }
  const key = await ensureKey(AI_CONSENT); if (!key) return;
  const view = $("#wtView"); const box = h('<div class="wt-doc wt-trans"></div>');
  box.innerHTML = loading("Translating the page into " + S.lang + "…"); view.prepend(box); busy(true, "Translating page…");
  try {
    const t = await geminiText(key, "Translate the following web page / story into " + S.lang + ", natural everyday language, keep paragraph breaks, meaning not word-by-word. Return ONLY the translated text:\n\n\"\"\"\n" + S.pageText.slice(0, PAGE_CAP) + "\n\"\"\"");
    box.innerHTML = '<div class="wt-transhead"><b>Translation · ' + esc(S.lang) + '</b> <button class="ghost small" data-cls>' + icon("x", 14) + "</button></div>" +
      '<div class="wt-transbody" dir="auto"><p>' + esc(t || "(no translation)").replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>") + "</p></div>";
    const c = box.querySelector("[data-cls]"); if (c) c.onclick = () => box.remove();
  } catch (e) { box.innerHTML = '<p class="muted">Translation failed: ' + esc(e.message) + "</p>"; if (/40[13]|API key|invalid/i.test(e.message)) forgetKey(); }
  finally { busy(false); }
}
async function translateParagraph(para) {
  const extra = para.querySelector(".wt-pextra");
  const text = para.querySelector(".wt-ptext").textContent.trim(); if (!text) return;
  const key = await ensureKey(AI_CONSENT); if (!key) return;
  extra.innerHTML = loading("Translating into " + S.lang + "…"); busy(true, "Translating…");
  try { const t = await geminiText(key, "Fix any spelling/typos and infer missing words, then translate into " + S.lang + ", natural everyday language, meaning not word-by-word. Return ONLY the translation:\n\n\"\"\"\n" + text.slice(0, 4000) + "\n\"\"\""); extra.innerHTML = '<div class="wt-ptrans" dir="auto">' + esc(t || "(no translation)") + "</div>"; }
  catch (e) { extra.innerHTML = '<p class="muted small">Translation failed: ' + esc(e.message) + "</p>"; if (/40[13]|API key|invalid/i.test(e.message)) forgetKey(); }
  finally { busy(false); }
}

// ---------------------------------------------------------------- settings --
function translatePrompt(mode, target, text) {
  const base = "You are an expert translator and text-corrector for ALL languages. You understand romanized text " +
    '(any Indian or other language written in English letters — "Tenglish", "Hinglish", etc.), casual chat slang, and ' +
    "informal rural/colloquial speech. Detect the source language and script automatically.\n\nSOURCE TEXT:\n\"\"\"\n" + text + "\n\"\"\"\n\n" +
    "FIRST silently fix spelling mistakes and typos, and predict/auto-complete any obviously missing, cut-off or mistyped words from context. " +
    "THEN translate the CORRECTED meaning (not word-by-word) into " + target + ", in a natural, everyday register. Keep the tone and emojis. " +
    "For slang, idioms and local/rural expressions, give the real intended meaning. If you corrected or guessed anything notable, say so briefly in 'notes'.";
  const extra = mode === "tenglish" ? " The source is likely a romanized Indian language; also transliterate it into its proper native script."
    : mode === "slang" ? " In 'notes', explain each slang / colloquial / rural word or phrase and what it actually means locally." : "";
  return base + extra + "\n\nReturn ONLY a JSON object (no markdown):\n" +
    '{"detected":"<source language & script>","translation":"<translation in ' + target + "'s native script>\",\"romanization\":\"<the translation in English letters, or empty if target is English>\",\"notes\":\"<slang/local-meaning notes, or empty>\"}";
}
function voiceOptions() {
  if (!VOICES.length) loadVoices();
  if (!VOICES.length) return "";
  return VOICES.slice().sort((a, b) => (a.lang || "").localeCompare(b.lang || "")).map((v) =>
    '<option value="' + esc(v.voiceURI) + '"' + (S.voiceURI === v.voiceURI ? " selected" : "") + ">" + esc(v.name + " (" + v.lang + ")") + "</option>").join("");
}
function settingsHtml() {
  return '<div class="wb-set">' +
    '<label class="wb-setrow"><span>Default search engine</span><select id="stEngine">' + ENGINES.map(([k, l]) => '<option value="' + k + '"' + (S.engine === k ? " selected" : "") + ">" + esc(l) + "</option>").join("") + "</select></label>" +
    '<label class="wb-setrow"><span>Reading mode by default</span><input type="checkbox" id="stRead"' + (S.readingMode ? " checked" : "") + "></label>" +
    '<label class="wb-setrow"><span>Auto scene pictures when a page opens</span><input type="checkbox" id="stAuto"' + (S.auto ? " checked" : "") + "></label>" +
    '<label class="wb-setrow"><span>How many scenes to auto-draw</span><select id="stAutoN">' + [2, 3, 5, 8].map((n) => '<option value="' + n + '"' + (S.autoN === n ? " selected" : "") + ">" + n + "</option>").join("") + "</select></label>" +
    '<label class="wb-setrow"><span>Reading speed</span><select id="stRate">' + RATES.map(([v, l]) => '<option value="' + v + '"' + (Math.abs(S.rate - v) < 0.06 ? " selected" : "") + ">" + l + "</option>").join("") + "</select></label>" +
    '<label class="wb-setrow"><span>Read-aloud voice</span><select id="stVoice"><option value="">Auto (match language)</option>' +
    '<option value="g"' + (S.voiceURI === "g" ? " selected" : "") + ">Natural online voice — Telugu/Hindi female</option>" + voiceOptions() + "</select></label>" +
    '<div class="row-btns" style="margin:6px 0 2px"><button class="ghost small" id="stTestVoice">' + icon("volume", 14) + " Test voice</button></div>" +
    '<p class="muted small" style="margin:2px 0 12px">Pick <b>Natural online voice</b> for a proper Telugu/Hindi <b>female</b> voice (uses Google online; if your phone blocks it, it quietly falls back to the phone\'s own voice). For a built-in offline Telugu voice, install it once: phone <b>Settings → System → Languages &amp; input → Text-to-speech → Google</b> (gear) → <b>Install voice data → Telugu</b> — then it appears in this list, and read-aloud prefers a female voice automatically.</p>' +
    '<p class="muted small" style="margin:4px 0 14px">Read-aloud & translate use the language chip on the page toolbar. Scene pictures & translation use your free Google AI key (below). Pages here are ad-free; translation and read-aloud work even on sites that block Google Translate.</p>' +
    '<div class="wb-settool"><h4>Translate text · Tenglish · slang</h4>' +
    '<textarea id="stText" class="wt-ta" rows="3" placeholder="Type or paste anything — English, Telugu, or Telugu-in-English like “nuvvu ekkada unnav”, chat slang, a message…"></textarea>' +
    '<div class="wt-label muted small">Into</div><div class="wt-chips" id="stLangs">' + LANGS.map(([n, nat], i) => '<span class="chip' + (i === 0 ? " on" : "") + '" data-lang="' + esc(n) + '">' + esc(n) + (n !== "English" ? ' <span class="n">' + esc(nat) + "</span>" : "") + "</span>").join("") + "</div>" +
    '<div class="wt-label muted small">Mode</div><div class="wt-chips" id="stModes">' + MODES.map(([k, l], i) => '<span class="chip' + (i === 0 ? " on" : "") + '" data-mode="' + k + '">' + esc(l) + "</span>").join("") + "</div>" +
    '<div class="row-btns"><button class="primary" id="stTr">' + icon("refresh", 15) + ' Translate</button><button class="ghost small" id="stClear">Clear</button></div><div id="stOut"></div></div>' +
    '<div class="wb-setbtns"><button class="ghost small" id="stKey">' + icon("settings", 14) + " " + (hasKey() ? "Remove AI key" : "Set AI key") + "</button>" +
    '<button class="ghost small danger-t" id="stHist">' + icon("trash", 14) + " Clear browsing history</button></div></div>";
}
function wireSettings(el, close) {
  let tlang = "Telugu", tmode = "translate";
  el.querySelector("#stEngine").onchange = (e) => { S.engine = e.target.value; localStorage.setItem(LS.engine, S.engine); const sel = $("#wbEngine"); if (sel) sel.value = S.engine; const ad = $("#wbAddr"); if (ad) ad.placeholder = "Search " + (ENGINES.find((x) => x[0] === S.engine) || ENGINES[0])[1] + ", or type a web address…"; };
  el.querySelector("#stRead").onchange = (e) => { S.readingMode = e.target.checked; localStorage.setItem(LS.read, S.readingMode ? "1" : "0"); if (S.curUrl) $("#wtView").classList.toggle("wb-reading", S.readingMode); const rm = $("#wbReadMode"); if (rm) rm.classList.toggle("on", S.readingMode); };
  el.querySelector("#stAuto").onchange = (e) => { S.auto = e.target.checked; localStorage.setItem(LS.auto, S.auto ? "1" : "0"); const a = $("#wbAuto"); if (a) a.classList.toggle("on", S.auto); };
  el.querySelector("#stAutoN").onchange = (e) => { S.autoN = +e.target.value; localStorage.setItem(LS.autoN, String(S.autoN)); };
  el.querySelector("#stRate").onchange = (e) => { S.rate = +e.target.value; localStorage.setItem(LS.rate, String(S.rate)); };
  el.querySelector("#stVoice").onchange = (e) => { S.voiceURI = e.target.value; localStorage.setItem(LS.voice, S.voiceURI); };
  el.querySelector("#stTestVoice").onclick = testVoice;
  el.querySelector("#stLangs").onclick = (e) => { const c = e.target.closest("[data-lang]"); if (!c) return; tlang = c.dataset.lang; [...el.querySelectorAll("#stLangs .chip")].forEach((x) => x.classList.toggle("on", x === c)); };
  el.querySelector("#stModes").onclick = (e) => { const c = e.target.closest("[data-mode]"); if (!c) return; tmode = c.dataset.mode; [...el.querySelectorAll("#stModes .chip")].forEach((x) => x.classList.toggle("on", x === c)); };
  el.querySelector("#stClear").onclick = () => { el.querySelector("#stText").value = ""; el.querySelector("#stOut").innerHTML = ""; };
  el.querySelector("#stTr").onclick = async () => {
    const text = el.querySelector("#stText").value.trim(); if (!text) { toast("Type something to translate"); return; }
    const key = await ensureKey(AI_CONSENT); if (!key) return;
    const out = el.querySelector("#stOut"); out.innerHTML = loading("Translating into " + tlang + "…"); busy(true, "Translating…");
    try {
      const j = parseJsonLoose(await geminiText(key, translatePrompt(tmode, tlang, text))) || {};
      out.innerHTML = '<div class="wt-out">' + (j.detected ? '<div class="muted small">Detected: ' + esc(j.detected) + "</div>" : "") +
        '<div class="wt-big" dir="auto">' + esc(j.translation || "") + "</div>" + (j.romanization ? '<div class="wt-rom">' + esc(j.romanization) + "</div>" : "") +
        (j.notes ? '<div class="wt-note"><b>Notes:</b> ' + esc(j.notes) + "</div>" : "") + "</div>";
    } catch (e) { out.innerHTML = '<p class="muted">Translation failed: ' + esc(e.message) + "</p>"; if (/40[13]|API key|invalid/i.test(e.message)) forgetKey(); }
    finally { busy(false); }
  };
  el.querySelector("#stKey").onclick = () => { if (hasKey()) { forgetKey(); toast("AI key removed"); } else ensureKey(AI_CONSENT); close(); };
  el.querySelector("#stHist").onclick = () => { close(); deleteAllHistory(); };
}

// ---------------------------------------------------------------- mount -----
export function mount(view, context) {
  S = {
    dev: (context && context.dev) || null,
    engine: localStorage.getItem(LS.engine) || "google",
    lang: localStorage.getItem(LS.lang) || "Telugu",
    auto: localStorage.getItem(LS.auto) !== "0",
    autoN: +(localStorage.getItem(LS.autoN) || 3),
    readingMode: localStorage.getItem(LS.read) === "1",
    appear: localStorage.getItem(LS.appear) || "",
    rate: +(localStorage.getItem(LS.rate) || 0.95),
    voiceURI: localStorage.getItem(LS.voice) || "",
    pageText: "", pageId: 0, autoRunning: false,
    hist: [], hi: -1, curUrl: "", curTitle: "",
    reading: null, readToken: 0, searchCache: new Map(), pageCache: new Map(), sceneCache: new Map(),
    audioEl: null, audioResolve: null, onlineBroken: false,
  };
  if (!ENGINES.some((e) => e[0] === S.engine)) S.engine = "google";
  view.innerHTML = shell();
  renderStart();
  idbPrune(300);
  loadVoices(); if (window.speechSynthesis) { try { speechSynthesis.onvoiceschanged = loadVoices; } catch (e) {} }

  $("#wbSearch").onclick = goFromAddr;
  $("#wbAddr").addEventListener("keydown", (e) => { if (e.key === "Enter") goFromAddr(); });
  $("#wbBack").onclick = navBack;
  $("#wbFwd").onclick = navFwd;
  $("#wbReload").onclick = () => { if (S.hi < 0) return; const e = S.hist[S.hi]; if (e.type === "page") { S.pageCache.delete(e.url); S.sceneCache.delete(e.url); } else if (e.type === "search") S.searchCache.delete(e.q); renderEntry(e); };
  $("#wbHome").onclick = renderStart;
  $("#wbEngine").onchange = (e) => { S.engine = e.target.value; localStorage.setItem(LS.engine, S.engine); $("#wbAddr").placeholder = "Search " + (ENGINES.find((x) => x[0] === S.engine) || ENGINES[0])[1] + ", or type a web address…"; };
  $("#wbOpenTab").onclick = () => {
    const q = $("#wbAddr").value.trim(); if (!q) { toast("Type a search or address first"); return; }
    if (looksLikeUrl(q) && !/\s/.test(q)) window.open(normUrl(q), "_blank", "noopener");
    else window.open(engineUrl() + encodeURIComponent(q), "_blank", "noopener");
  };
  $("#wbSettings").onclick = () => { const sh = sheet("Browser settings", settingsHtml()); wireSettings(sh.el, sh.close); };

  // viewer: links, paragraph tools, images, recent chips, double-click to read
  $("#wtView").addEventListener("click", (e) => {
    const rec = e.target.closest("[data-h],[data-q]");
    if (rec && rec.classList.contains("wb-rec")) { const u = rec.dataset.h, q = rec.dataset.q; if (u) navTo({ type: "page", url: u }); else if (q) { $("#wbAddr").value = q; navTo({ type: "search", q }); } return; }
    const a = e.target.closest("[data-inurl]"); if (a) { e.preventDefault(); navTo({ type: "page", url: a.dataset.inurl }); return; }
    const pic = e.target.closest("[data-pic]"); if (pic) { pictureParagraph(pic.closest(".wt-para")); return; }
    const ptr = e.target.closest("[data-ptr]"); if (ptr) { translateParagraph(ptr.closest(".wt-para")); return; }
    const say = e.target.closest("[data-say]"); if (say) { const para = say.closest(".wt-para"); const i = paraList().indexOf(para); if (i >= 0) readFrom(i); return; }
    const img = e.target.closest("img.wt-img, img.wt-scene, img.wt-fig"); if (img) import("../util.js").then((u) => u.imageLightbox(img.src));
  });
  $("#wtView").addEventListener("dblclick", (e) => {
    const para = e.target.closest(".wt-para[data-read]"); if (!para) return;
    const i = paraList().indexOf(para); if (i >= 0) { const sel = window.getSelection && window.getSelection(); if (sel && String(sel).length > 2) sel.removeAllRanges(); readFrom(i); }
  });
}

export function unmount() { stopTTS(); S = null; }

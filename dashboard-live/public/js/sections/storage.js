// Storage & cleanup: how full the free database / image store is, why uploads can stop, and a
import { shotsRange, latestShots } from "../shotstore.js";
// cleanup analyzer that finds unimportant data (blank / home / system screens, duplicates, telecom
// and system notices, system-app text) so it can be deleted in bulk - or protected with ⭐.
import { db, sub, doc, collection, getDocs, getCountFromServer, query, where, orderBy, limit, setDoc } from "../fb.js";
import { eventsRange, eventsPage } from "../evstore.js";
import { $, esc, h, fmtTime, fmtDateTime, thumbSrc, appEmoji, APP_NAMES, CHAT_PKGS, loading, empty, errorBox, toast, confirmBox,
  dateFilter, dateRange, imageLightbox, fullSrc, withBusy, deletePrefs } from "../util.js";
import { deleteShots, binAndDelete, binEvents, setShotImportant, setEventImportant } from "../actions.js";
import { icon } from "../icons.js";

let S = null;

// Free Spark plan limits (per project, shared by ALL phones and the dashboard).
const LIM = { writes: 20000, deletes: 20000, reads: 50000, storedBytes: 1024 ** 3 };
// Rough average stored size per doc (fields + index entries), used only for the estimate.
const AVG = { screens: 900, screenFull: 70000, hours: 600, notifications: 900, notifImages: 30000, events: 800, locations: 350,
  callLogs: 500, appCalls: 600, activity: 4000, contacts: 6000, media: 1500, recycleBin: 1500, geofenceEvents: 400 };
const COLLS = Object.keys(AVG);

/** When the free daily quotas reset: midnight US-Pacific (13:30 / 12:30 IST). */
function quotaReset() {
  const now = new Date();
  const pt = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const offset = now.getTime() - pt.getTime();               // local - pacific
  const ptMidnight = new Date(pt); ptMidnight.setHours(0, 0, 0, 0);
  const last = ptMidnight.getTime() + offset;
  return { last, next: last + 86400000 };
}

export async function mount(view, ctx) {
  S = { ctx, el: null, date: { k: "today" }, range: null, res: null, sel: new Set(), tab: "screens" };
  S.el = h('<div><div class="page-h"><h2>Storage & cleanup</h2><span class="sp"></span>' +
    '<button class="small ghost" id="stRefresh" title="Re-check">' + icon("refresh", 16) + "</button></div>" +
    '<div id="stUsage">' + loading("Checking the database…") + "</div>" +
    '<div class="card"><h3>🧹 Cleanup analyzer</h3><p class="muted small">Finds data that is usually not important: blank and home screens, system screens, duplicate screenshots, ' +
    'telecom / SIM / system notices (Jio, Airtel, OTP-less promos, “USB charging”…), and system-app text. Pick a day, review, untick anything you want to keep, then delete — or mark it ⭐ so it is never deleted.</p>' +
    '<div class="filters"><div class="chips" id="stDates"></div></div>' +
    '<div class="row-btns"><button class="primary" id="stScan">' + icon("search", 16) + " Analyze this day</button></div>" +
    '<div id="stRes"></div></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  S.range = dateRange(S.date);
  dateFilter($("#stDates", S.el), S.date, (r) => { S.range = r; S.res = null; $("#stRes", S.el).innerHTML = ""; });
  $("#stScan", S.el).onclick = () => analyze();
  $("#stRefresh", S.el).onclick = () => { S.ctx.cache.delete("st_usage"); usage(); };
  usage();
}

// ===================== usage =====================
async function usage() {
  const box = $("#stUsage", S.el);
  box.innerHTML = loading("Checking the database…");
  const { last, next } = quotaReset();
  let u = S.ctx.cache.get("st_usage");
  try {
    if (!u) {
      const devs = (await getDocs(collection(db, "devices"))).docs.map((d) => ({ id: d.id, ...d.data() }));
      const cnt = async (dev, c, since) => {
        try {
          const q = since ? query(sub(dev, c), where(c === "recycleBin" ? "deletedAt" : "time", ">=", since)) : sub(dev, c);
          return (await getCountFromServer(q)).data().count;
        } catch (e) { return 0; }
      };
      // Stored-data estimate (aggregation counts cost ~1 read per 1000 docs).
      let bytes = 0; const perColl = {};
      const today = {};
      await Promise.all(devs.map(async (d) => {
        await Promise.all(COLLS.map(async (c) => {
          const n = await cnt(d.id, c); perColl[c] = (perColl[c] || 0) + n; bytes += n * AVG[c];
        }));
        await Promise.all(["screens", "events", "notifications", "locations", "recycleBin"].map(async (c) => {
          today[c] = (today[c] || 0) + await cnt(d.id, c, last);
        }));
      }));
      // Writes since the reset: each new doc is a write; locations also update the device doc;
      // a recycle-bin move is a write + a delete. The phones' hour-index / health writes are extra.
      const estWrites = (today.screens || 0) + (today.events || 0) + (today.notifications || 0) + 2 * (today.locations || 0) + (today.recycleBin || 0) + devs.length * 300;
      u = { devs, bytes, perColl, today, estWrites, at: Date.now() };
      S.ctx.cache.set("st_usage", u);
    }
    const probe = await writeProbe();
    if (!S) return;
    renderUsage(box, u, probe, next);
  } catch (e) { box.innerHTML = errorBox(e); }
}

/** Is the database accepting writes right now? A tiny write that must reach the server in 8 s. */
async function writeProbe() {
  const p = setDoc(doc(db, "devices", S.ctx.dev, "commands", "_probe"), { type: "noop", done: true, ts: Date.now() });
  const r = await Promise.race([p.then(() => "ok", (e) => (/resource|quota|exhaust/i.test(e.code + e.message) ? "blocked" : "error")),
    new Promise((res) => setTimeout(() => res("blocked?"), 8000))]);
  return r;
}

const pct = (a, b) => Math.min(100, Math.round((a / b) * 100));
const bar = (p, warn = 70, bad = 90) => '<div class="meter"><span style="width:' + p + "%;background:" + (p >= bad ? "#e5484d" : p >= warn ? "#f5a524" : "#30a46c") + '"></span></div>';
const gb = (b) => (b / 1024 ** 3).toFixed(2) + " GB";
const mb = (b) => (b / 1024 ** 2 >= 1024 ? gb(b) : Math.round(b / 1024 ** 2) + " MB");

function renderUsage(box, u, probe, next) {
  const dev = S.ctx.device || {}, cld = dev.cldUsage || null, ss = (dev.health || {}).shotStats || null;
  const wp = pct(u.estWrites, LIM.writes), sp = pct(u.bytes, LIM.storedBytes);
  const blocked = probe !== "ok";
  const nd = new Date(next), sameDay = nd.toDateString() === new Date().toDateString();
  const resetAt = (sameDay ? "today " : "tomorrow ") + nd.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  let html = "";
  if (blocked) {
    html += '<div class="card alert-bad"><h3>⛔ New data is not being saved right now</h3><p>The database refused a test write' + (probe === "blocked?" ? " (no answer in 8 s)" : "") +
      '. On the free plan this almost always means the <b>daily limit of 20,000 writes</b> is used up — the phones keep capturing but Firestore rejects every upload until the limit resets at <b>' + esc(resetAt) +
      "</b>. Deletes you make now are applied here at once and finish syncing after the reset. <b>Tip:</b> tick “Delete permanently” — permanent deletes use the separate delete allowance.</p></div>";
  }
  html += '<div class="grid2">';
  const parts = (u.today.screens || 0) + " screenshots, " + (u.today.events || 0) + " text captures, " +
    (u.today.notifications || 0) + " notifications, " + (u.today.locations || 0) + " locations, " + (u.today.recycleBin || 0) + " moved to bin";
  if (blocked) {
    // The count below is by CAPTURE time. After a blocked day the phones upload their backlog at the
    // reset: those docs carry yesterday's capture times, so they're invisible to this count even
    // though they used today's writes. When the probe fails, the real number is "all of it".
    html += '<div class="card"><h3>Firestore · today’s writes</h3><div class="big" style="color:#e5484d">Limit reached <span class="muted small">20,000 of 20,000</span></div>' + bar(100) +
      '<p class="muted small">The test write was refused, so the whole daily allowance is used. Most of it is usually the <b>backlog</b>: everything the phones captured while saving was blocked is uploaded right after the reset, and it uses the new day’s writes. Those items keep their original capture time, so they aren’t in this day’s counts (captured since the reset: ' + parts + "). Resets " + esc(resetAt) +
      '. If this happens every day, lower the daily screenshot limit in Settings.</p>' +
      '<p class="small">Status: <b style="color:#e5484d">writes blocked</b></p></div>';
  } else {
    html += '<div class="card"><h3>Firestore · today’s writes</h3><div class="big">≈ ' + u.estWrites.toLocaleString() + ' <span class="muted small">of 20,000</span></div>' + bar(wp) +
      '<p class="muted small">Estimated from what all ' + u.devs.length + " phones captured since the last reset (" + parts + "). A backlog uploaded after a blocked day isn’t included, so the real number can be higher. Resets " + esc(resetAt) + ".</p>" +
      '<p class="small">Status: <b style="color:#30a46c">accepting writes</b></p></div>';
  }
  html += '<div class="card tap" id="stStored"><h3>Firestore · stored data</h3><div class="big">≈ ' + mb(u.bytes) + ' <span class="muted small">of 1 GB</span></div>' + bar(sp) +
    '<p class="muted small">Estimate from document counts. Tap for the breakdown.</p></div>';
  if (cld) {
    const cp = pct(cld.credits || 0, cld.limit || 25);
    html += '<div class="card"><h3>Cloudinary · images & video</h3><div class="big">' + (cld.credits || 0).toFixed(1) + ' <span class="muted small">of ' + (cld.limit || 25) + " credits (30 days)</span></div>" + bar(cp) +
      '<p class="muted small">Storage ' + gb(cld.storage || 0) + " · transformations " + (cld.transformations || 0).toLocaleString() + " · bandwidth " + gb(cld.bandwidth || 0) +
      ". Updated " + esc(fmtDateTime(cld.at || 0)) + ".</p>" + (cp >= 100 ? '<p class="small" style="color:#e5484d">Over the free limit — Cloudinary may stop uploads/delivery. The dashboard no longer requests thumbnails (that used most credits); the rolling 30-day total drops day by day.</p>' : "") + "</div>";
  } else {
    html += '<div class="card"><h3>Cloudinary · images & video</h3><p class="muted small">Usage is read with the private API secret, so it is reported by the PC maintenance job (<code>maintenance/push_usage.py</code>). Not reported yet.</p></div>';
  }
  if (ss) {
    const sk = Object.keys(ss).filter((k) => k.startsWith("skip_"));
    html += '<div class="card"><h3>This phone · screenshots today</h3><div class="big">' + (ss.uploaded || 0) + ' <span class="muted small">uploaded</span></div>' +
      '<p class="muted small">Skipped on the phone (saved writes): ' + (sk.length ? sk.map((k) => ({ skip_duplicate: "duplicates", skip_blank: "blank", skip_home: "home screen", skip_cap: "over daily cap" }[k] || k) + " " + ss[k]).join(" · ") : "none") + "</p></div>";
  }
  html += "</div>";
  box.innerHTML = html;
  $("#stStored", box).onclick = () => {
    const rows = Object.entries(u.perColl).filter(([, n]) => n).sort((a, b) => b[1] * AVG[b[0]] - a[1] * AVG[a[0]]);
    const m = h('<div class="modal"><div class="sheet wide"><h3>Stored data by type (all phones)</h3>' + rows.map(([c, n]) =>
      '<div class="row"><div class="grow"><div class="t1">' + esc(c) + '</div><div class="t2">' + n.toLocaleString() + " docs</div></div><b>≈ " + mb(n * AVG[c]) + "</b></div>").join("") +
      '<p class="muted small">Biggest wins: empty the recycle bin, delete old screenshots / locations. Images live on Cloudinary, not in Firestore.</p><div class="sheet-btns"><button class="primary" data-x>Close</button></div></div></div>');
    m.onclick = (e) => { if (e.target === m || e.target.closest("[data-x]")) m.remove(); };
    document.body.appendChild(m);
  };
}

// ===================== analyzer =====================
const SYS_PKG = /^(android|com\.android\.(systemui|phone|stk|server\.telecom|providers\..*|vending|bluetooth|nfc|shell|cellbroadcastreceiver.*)|com\.google\.android\.(gms|gsf|apps\.wellbeing|packageinstaller|setupwizard)|com\.(motorola|nothing|samsung|miui|oneplus|oplus|coloros)\.[a-z.]*(system|update|battery|care|setting|service|launcher)[a-z.]*|com\.jio\..*|com\.myairtelapp|com\.vodafone.*)$/i;
const LAUNCHER = /launcher/i;
const TELECOM = /\b(jio|airtel|vodafone|\bvi\b|bsnl|recharge|data (pack|balance|limit|usage)|daily (data|limit|quota)|validity|plan expir|% of your|sim card|sim \d|network (connected|disconnected)|mobile data|hotspot|usb (charging|debugging|file|preferences)|charging|battery (low|full|saver)|update available|system update|software update|backup (complete|in progress)|downloading|download complete|screenshot saved|screen recording|wi-?fi|bluetooth|nfc|vpn|cast(ing)?|syncing|google play (protect|services)|location (accessed|is on)|running in the background|is running|tap for more options|silent notifications|do not disturb)\b/i;
const DLT_SENDER = /^[A-Z]{2}-[A-Z0-9]{3,9}(-[A-Z])?$/;        // Indian bulk-SMS headers: JM-JIOPAY, VM-AIRTEL
const PROMO = /\b(offer|cashback|discount|sale|coupon|win|congratulations|reward|% off|lowest price|limited time|subscribe|kyc|loan|credit limit)\b/i;

async function loadRange(coll, max = 700) {
  const r = S.range;
  if (coll === "events") return r ? eventsRange(S.ctx.dev, r.from, r.to, max) : eventsPage(S.ctx.dev, {}, max);
  if (coll === "screens") return r ? shotsRange(S.ctx.dev, r.from, r.to, max, true) : latestShots(S.ctx.dev, max);
  const q = r ? query(sub(S.ctx.dev, coll), where("time", ">=", r.from), where("time", "<", r.to), orderBy("time", "desc"), limit(max))
    : query(sub(S.ctx.dev, coll), orderBy("time", "desc"), limit(max));
  return (await getDocs(q)).docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function analyze() {
  const out = $("#stRes", S.el);
  out.innerHTML = loading("Loading this day’s data…");
  S.sel = new Set();
  try {
    const [shots, notifs, events] = await Promise.all([loadRange("screens"), loadRange("notifications"), loadRange("events")]);
    const res = { shots: [], notifs: [], events: [] };
    const reason = new Map();   // id -> label

    // --- screenshots: package rules first (free), then pixels (blank + duplicates) ---
    const live = shots.filter((s) => !s.important && !s.deleteGroup).sort((a, b) => (a.time || 0) - (b.time || 0));
    for (const s of live) {
      if (LAUNCHER.test(s.pkg || "")) { reason.set(s.id, "Home screen"); res.shots.push(s); }
      else if (s.pkg && SYS_PKG.test(s.pkg)) { reason.set(s.id, "System screen (" + (s.pkg.split(".").pop()) + ")"); res.shots.push(s); }
    }
    out.innerHTML = loading("Checking " + live.length + " screenshots for blank and duplicate screens…");
    let prev = null, done = 0;
    for (const s of live) {
      if (!S) return;
      if (reason.has(s.id)) { prev = null; continue; }
      const f = await fingerprint(s);
      done++; if (done % 25 === 0) out.innerHTML = loading("Checking screenshots… " + done + " / " + live.length);
      if (!f) { prev = null; continue; }
      if (f.blank) { reason.set(s.id, "Blank screen"); res.shots.push(s); continue; }
      if (prev && prev.pkg === s.pkg && dist(prev.f.hash, f.hash) <= 10) { reason.set(s.id, "Duplicate of " + fmtTime(prev.s.time || 0)); res.shots.push(s); continue; }
      prev = { s, f, pkg: s.pkg };
    }

    // --- notifications (non-chat): telecom / system / promo / repeats ---
    const seenN = new Set();
    for (const n of notifs.sort((a, b) => (a.time || 0) - (b.time || 0))) {
      if (n.important) continue;
      const txt = (n.title || "") + " " + (n.text || "");
      const k = n.package + "|" + (n.title || "") + "|" + (n.text || "");
      // Bulk-SMS senders (JM-JIOINF, VM-AIRTEL…) come through the SMS app, which otherwise counts as chat.
      const telecom = DLT_SENDER.test(String(n.title || n.conv || "").trim()) || /^(jio|airtel|vodafone|vi|bsnl)\b/i.test(String(n.title || n.conv || "").trim());
      const isChat = (n.ms || CHAT_PKGS.has(n.package)) && !telecom;
      let why = "";
      if (isChat) { seenN.add(k); continue; }          // real conversations are never suggested
      if (telecom) why = "Telecom / bulk SMS";
      else if (seenN.has(k)) why = "Repeated notification";
      else if (SYS_PKG.test(n.package || "")) why = "System notice";
      else if (TELECOM.test(txt)) why = "Phone / network status";
      else if (PROMO.test(txt) && !/otp|code/i.test(txt)) why = "Promotion";
      seenN.add(k);
      if (why) { reason.set(n.id, why); res.notifs.push(n); }
    }

    // --- links & text events: system apps, keyboards, repeats ---
    const seenE = new Set();
    for (const e of events.sort((a, b) => (a.time || 0) - (b.time || 0))) {
      if (e.important) continue;
      const k = e.pkg + "|" + (e.text || "");
      let why = "";
      if (seenE.has(k)) why = "Repeated text";
      else if (LAUNCHER.test(e.pkg || "")) why = "Home screen text";
      else if (/inputmethod|keyboard|gboard|swiftkey/i.test(e.pkg || "")) why = "Keyboard";
      else if (SYS_PKG.test(e.pkg || "")) why = "System app text";
      else if (e.type === "tap" && String(e.text || "").trim().length < 3) why = "Empty tap";
      seenE.add(k);
      if (why) { reason.set(e.id, why); res.events.push(e); }
    }
    S.res = res; S.reason = reason;
    // Everything found starts ticked; untick what you want to keep.
    [...res.shots, ...res.notifs, ...res.events].forEach((x) => S.sel.add(x.id));
    S.tab = res.shots.length ? "screens" : res.notifs.length ? "notifs" : "events";
    renderRes();
  } catch (e) { out.innerHTML = errorBox(e); }
}

/** Grey 17x17 sample of a screenshot -> {blank, hash}. Cloudinary sends CORS headers, so the
 *  canvas stays readable. Old base64 shots work too. */
const fpCache = new Map();
function fingerprint(s) {
  const src = thumbSrc(s); if (!src) return Promise.resolve(null);
  if (fpCache.has(s.id)) return fpCache.get(s.id);
  const p = new Promise((resolve) => {
    const img = new Image(); img.crossOrigin = "anonymous";
    const t = setTimeout(() => resolve(null), 8000);
    img.onload = () => {
      clearTimeout(t);
      try {
        const W = 17, H = 17, c = document.createElement("canvas"); c.width = W; c.height = H;
        const g = c.getContext("2d", { willReadFrequently: true });
        const top = Math.round(img.naturalHeight * 0.06);
        g.drawImage(img, 0, top, img.naturalWidth, img.naturalHeight - top, 0, 0, W, H);
        const d = g.getImageData(0, 0, W, H).data, grey = [];
        for (let i = 0; i < d.length; i += 4) grey.push((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000);
        const mean = grey.reduce((a, b) => a + b, 0) / grey.length;
        const sd = Math.sqrt(grey.reduce((a, b) => a + (b - mean) ** 2, 0) / grey.length);
        const hash = [];
        for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) hash.push(grey[y * W + x] > grey[y * W + x + 1] ? 1 : 0);
        resolve({ blank: sd < 4, hash });
      } catch (e) { resolve(null); }
    };
    img.onerror = () => { clearTimeout(t); resolve(null); };
    img.src = src;
  });
  fpCache.set(s.id, p);
  return p;
}
const dist = (a, b) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };

function renderRes() {
  const out = $("#stRes", S.el), r = S.res;
  const total = r.shots.length + r.notifs.length + r.events.length;
  if (!total) { out.innerHTML = empty("✨", "Nothing unimportant found for this day."); return; }
  const tabs = [["screens", "🖼 Screenshots", r.shots], ["notifs", "🔔 Notices", r.notifs], ["events", "🔗 Text & taps", r.events]];
  const list = tabs.find((t) => t[0] === S.tab)[2];
  const nSel = [...r.shots, ...r.notifs, ...r.events].filter((x) => S.sel.has(x.id)).length;
  // Group by reason so whole kinds can be kept/removed at once.
  const groups = new Map();
  list.forEach((x) => { const k = S.reason.get(x.id).replace(/ of .*$/, "").replace(/ \(.*\)$/, ""); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
  let html = '<div class="chips" style="margin:12px 0">' + tabs.map(([k, l, a]) => '<span class="chip' + (S.tab === k ? " on" : "") + '" data-tab="' + k + '">' + l + ' <span class="n">' + a.length + "</span></span>").join("") + "</div>";
  html += '<div class="row-btns sticky-acts"><span class="muted small">' + nSel + " of " + total + ' selected</span>' +
    '<button class="small ghost" data-act="all">Select all</button><button class="small ghost" data-act="none">Select none</button>' +
    '<span class="muted small">Tip: Shift+click selects a range</span><span class="sp"></span>' +
    '<button class="small" data-act="star">' + icon("star", 15) + " Keep (⭐ important)</button>" +
    '<button class="small danger" data-act="del"' + (nSel ? "" : " disabled") + ">" + icon("trash", 15) + " Delete selected</button></div>";
  for (const [k, items] of groups) {
    const allOn = items.every((x) => S.sel.has(x.id));
    html += '<div class="an-group"><label class="an-gh"><input type="checkbox" data-grp="' + esc(k) + '"' + (allOn ? " checked" : "") + "> <b>" + esc(k) + '</b> <span class="muted">· ' + items.length + "</span></label>";
    if (S.tab === "screens") {
      html += '<div class="shots">' + items.map((s) => '<div class="shot' + (S.sel.has(s.id) ? " sel" : "") + '" data-id="' + esc(s.id) + '"><img class="ok" loading="lazy" src="' + esc(thumbSrc(s)) + '" alt="">' +
        '<span class="rpick">' + (S.sel.has(s.id) ? "✓" : "") + '</span><div class="cap"><span>' + esc(fmtTime(s.time || 0)) + " · " + esc(APP_NAMES[s.pkg] || (s.pkg || "").split(".").pop() || "") + "</span><button class=\"an-view\" data-view=\"" + esc(s.id) + "\" title=\"View\">🔍</button></div></div>").join("") + "</div>";
    } else {
      html += items.map((x) => '<div class="row tap' + (S.sel.has(x.id) ? " sel" : "") + '" data-id="' + esc(x.id) + '"><span class="rpick">' + (S.sel.has(x.id) ? "✓" : "") + "</span>" +
        '<div class="grow"><div class="t1">' + appEmoji(x.package || x.pkg) + " " + esc(x.title || x.app || APP_NAMES[x.pkg] || x.pkg || x.type || "") + '</div><div class="t2">' + esc(String(x.text || x.url || "").slice(0, 140)) + "</div></div>" +
        '<span class="muted small">' + esc(fmtTime(x.time || 0)) + "</span></div>").join("");
    }
    html += "</div>";
  }
  out.innerHTML = html;
  out.onclick = async (e) => {
    const t = e.target.closest("[data-tab]"); if (t) { S.tab = t.dataset.tab; renderRes(); return; }
    const a = e.target.closest("[data-act]");
    if (a && (a.dataset.act === "all" || a.dataset.act === "none")) { list.forEach((x) => a.dataset.act === "all" ? S.sel.add(x.id) : S.sel.delete(x.id)); renderRes(); return; }
    if (a) { await act(a.dataset.act); return; }
    if (e.target.matches("[data-grp]")) {
      const items = groups.get(e.target.dataset.grp); items.forEach((x) => e.target.checked ? S.sel.add(x.id) : S.sel.delete(x.id)); renderRes(); return;
    }
    const v = e.target.closest("[data-view]");
    if (v) { const s = r.shots.find((x) => x.id === v.dataset.view); if (s) imageLightbox(fullSrc(s) || thumbSrc(s), S.reason.get(s.id) + " · " + fmtDateTime(s.time || 0)); return; }
    const it = e.target.closest("[data-id]"); if (!it) return;
    const id = it.dataset.id;
    // Shift+click: apply this item's new state to everything between it and the last clicked one.
    const order = [...out.querySelectorAll("[data-id]")].map((x) => x.dataset.id);
    const on = !S.sel.has(id);
    if (e.shiftKey && S.lastClick && order.includes(S.lastClick)) {
      const [a1, b1] = [order.indexOf(S.lastClick), order.indexOf(id)].sort((x, y) => x - y);
      order.slice(a1, b1 + 1).forEach((x) => on ? S.sel.add(x) : S.sel.delete(x));
    } else if (on) S.sel.add(id); else S.sel.delete(id);
    S.lastClick = id; renderRes();
  };
}

async function act(kind) {
  const r = S.res, dev = S.ctx.dev;
  const pick = (a) => a.filter((x) => S.sel.has(x.id));
  const shots = pick(r.shots), notifs = pick(r.notifs), events = pick(r.events);
  const n = shots.length + notifs.length + events.length;
  if (!n) { toast("Nothing selected"); return; }
  if (kind === "star") {
    await withBusy("Updating…", async () => {
      await Promise.all([...shots.map((s) => setShotImportant(dev, s.id, true)), ...events.map((e) => setEventImportant(dev, e.id, true))].map((p) => Promise.race([p, new Promise((res) => setTimeout(res, 3000))])));
    });
    const keep = new Set([...shots, ...notifs, ...events].map((x) => x.id));
    ["shots", "notifs", "events"].forEach((k) => { r[k] = r[k].filter((x) => !keep.has(x.id)); });
    keep.forEach((id) => S.sel.delete(id));
    toast("Kept " + n + " item" + (n === 1 ? "" : "s") + (notifs.length ? " (notices are simply left in place)" : "") + " — they won’t be suggested again");
    renderRes(); return;
  }
  if (!(await confirmBox({ title: "Delete " + n + " item" + (n === 1 ? "" : "s") + "?", message: shots.length + " screenshots, " + notifs.length + " notices, " + events.length +
    " text captures. They go to the recycle bin (7 days) unless you delete permanently.", okText: "Delete" }))) return;
  await withBusy("Deleting…", async () => {
    try {
      if (shots.length) await deleteShots(dev, shots);
      if (notifs.length) await binAndDelete(dev, notifs.map((m) => ({ coll: "notifications", id: m.id, data: m, kind: "notif", label: m.title || m.app || "Notice", sub: String(m.text || "").slice(0, 40) })));
      if (events.length) await binEvents(dev, events);
    } catch (e) { toast("Delete failed: " + e.message); return; }
  });
  const gone = new Set([...shots, ...notifs, ...events].map((x) => x.id));
  ["shots", "notifs", "events"].forEach((k) => { r[k] = r[k].filter((x) => !gone.has(x.id)); });
  gone.forEach((id) => S.sel.delete(id));
  [...S.ctx.cache.keys()].filter((k) => /^(notifs|shots:|cnt:|hours|ov_)/.test(k)).forEach((k) => S.ctx.cache.delete(k));
  toast((deletePrefs.permanent ? "Deleted " : "Moved to recycle bin: ") + n + " item" + (n === 1 ? "" : "s"));
  renderRes();
}

export function unmount() { S = null; }

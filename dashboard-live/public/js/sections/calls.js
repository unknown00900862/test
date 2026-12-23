import { sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, avatar, fmtDateTime, fmtDur, appEmoji, numKey, loading, empty, errorBox, toast, confirmBox, selectBar, removeSelectBar, sheet,
  dateFilter, rangeKey, avatarImg, contactPhotoSrc, imageLightbox, timeAgo, isDeletedText } from "../util.js";
import { loadContacts } from "./contacts.js";
import { deleteCalls, setCallImportant } from "../actions.js";

const PAGE = 60;
import { icon } from "../icons.js";
let S = null;

const ICON = { incoming: ["↙", "var(--ok)"], outgoing: ["↗", "var(--accent)"], missed: ["✕", "var(--bad)"], rejected: ["⛔", "var(--bad)"] };

export async function mount(view, ctx) {
  S = { ctx, kind: "phone", filter: "all", sel: null, el: null, date: { k: "all" }, range: null, q: "" };
  S.el = h('<div><div class="page-h"><h2>Calls</h2><span class="sp"></span>' +
    '<span class="chip on" data-kind="phone">📞 Phone calls</span><span class="chip" data-kind="app">📱 App calls</span>' +
    '<button class="small" id="clSelect">' + icon("select", 16) + 'Select</button><button class="small ghost" id="clRefresh" title="Reload">' + icon("refresh", 16) + '</button></div>' +
    '<div class="filters"><input type="search" id="clSearch" placeholder="Search name or number">' +
    '<div class="chips" id="clDates"></div><div class="chips" id="clFilters"></div></div><div class="card" id="clList"></div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  dateFilter($("#clDates", S.el), S.date, (r) => { S.range = r; S.sel = S.sel && new Set(); show(); });
  let t = null;
  $("#clSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); const st = S.ctx.cache.get(cacheKey()); if (st) render(st); }, 200); };
  $("#clRefresh", S.el).onclick = () => { [...S.ctx.cache.keys()].filter((k) => k.startsWith("calls:")).forEach((k) => S.ctx.cache.delete(k)); show(); };
  S.el.querySelector(".page-h").onclick = (e) => {
    const c = e.target.closest("[data-kind]"); if (!c) return;
    S.kind = c.dataset.kind; S.filter = "all"; S.sel = null;
    S.el.querySelectorAll("[data-kind]").forEach((x) => x.classList.toggle("on", x === c));
    show();
  };
  $("#clSelect", S.el).onclick = () => { S.sel = S.sel ? null : new Set(); show(); };
  $("#clFilters", S.el).onclick = (e) => { const c = e.target.closest("[data-f]"); if (c) { S.filter = c.dataset.f; S.sel = S.sel && new Set(); show(); } };
  show();
}

function filtersHtml() {
  const f = S.kind === "phone"
    ? [["all", "All"], ["missed", "Missed"], ["deleted", icon("trash", 14) + " Deleted on phone"], ["important", icon("star", 14) + " Important"]]
    : [["all", "All"], ["video", "Video"], ["missed", "Missed"], ["important", icon("star", 14) + " Important"]];
  return f.map(([k, l]) => '<span class="chip' + (S.filter === k ? " on" : "") + '" data-f="' + k + '">' + l + "</span>").join("");
}

const cacheKey = () => "calls:" + S.kind + ":" + S.filter + ":" + rangeKey(S.range);

async function show() {
  $("#clFilters", S.el).innerHTML = filtersHtml();
  $("#clSelect", S.el).innerHTML = S.sel ? "Done" : icon("select", 16) + "Select";
  const box = $("#clList", S.el), mine = S, key = cacheKey();
  let st = S.ctx.cache.get(key);
  if (!st) {
    box.innerHTML = loading();
    st = { rows: [], cursor: null, more: false, special: S.filter !== "all" };
    try { await loadPage(st); } catch (e) { if (S === mine) box.innerHTML = errorBox(e); return; }
    S.ctx.cache.set(key, st);
  }
  if (S !== mine) return;
  render(st);
  // Fill in names for unknown numbers from the phone's address book (loaded once, shared).
  if (S.kind === "phone" && st.rows.some((r) => !r.name && r.number) && !S.ctx.cache.get("contacts")) {
    try { await loadContacts(S.ctx); if (S === mine) render(st); } catch (e) {}
  }
}

async function loadPage(st) {
  const coll = S.kind === "phone" ? "callLogs" : "appCalls";
  let q;
  if (S.filter === "deleted") q = query(sub(S.ctx.dev, coll), where("deleted", "==", true), limit(300));
  else if (S.filter === "missed") q = query(sub(S.ctx.dev, coll), where(S.kind === "phone" ? "type" : "direction", "==", "missed"), limit(300));
  else if (S.filter === "video") q = query(sub(S.ctx.dev, coll), where("media", "==", "video"), limit(300));
  else if (S.filter === "important") q = query(sub(S.ctx.dev, coll), where("important", "==", true), limit(300));
  else if (S.range) {   // one day: load every call of that day
    q = query(sub(S.ctx.dev, coll), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(500));
  } else {
    q = query(sub(S.ctx.dev, coll), orderBy("time", "desc"), limit(PAGE));
    if (st.cursor) q = query(q, startAfter(st.cursor));
  }
  const snap = await getDocs(q);
  st.rows = st.rows.concat(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  if (st.special) st.rows.sort((a, b) => (b.time || 0) - (a.time || 0));   // filtered queries skip orderBy (no extra index needed)
  st.cursor = snap.docs[snap.docs.length - 1] || st.cursor;
  st.more = !st.special && !S.range && snap.size === PAGE;
}

/** Rows to show: date filter (for type filters, which can't combine with a date query) + search. */
function visible(st) {
  let rows = st.rows;
  if (S.range && st.special) rows = rows.filter((r) => (r.time || 0) >= S.range.from && (r.time || 0) < S.range.to);
  if (S.q) {
    const q = S.q, qd = q.replace(/\D/g, "");
    rows = rows.filter((r) => [r.name, nameFor(r), r.contact, r.app].some((x) => String(x || "").toLowerCase().includes(q)) ||
      (qd.length >= 3 && String(r.number || "").replace(/\D/g, "").includes(qd)));
  }
  return rows;
}

function nameFor(r) {
  if (r.name) return r.name;
  const book = S.ctx.cache.get("contacts");
  if (book && r.number) { const k = numKey(r.number), c = book.find((x) => (x.numbers || []).some((n) => numKey(n) === k)); if (c) return c.displayName; }
  return "";
}

function render(st) {
  const box = $("#clList", S.el), rows = visible(st);
  S.rows = rows;
  if (!rows.length) {
    removeSelectBar(S.el);
    box.innerHTML = empty(S.kind === "phone" ? "📞" : "📱", S.q ? "No calls match your search." : S.filter === "deleted" ? "No calls deleted on the phone." :
      S.filter === "important" ? "No ⭐ calls." : S.range ? "No calls on this day." : "No calls yet.") + (st.more ? '<button class="more" data-more>Load older calls</button>' : "");
    const m = box.querySelector("[data-more]"); if (m) m.onclick = async () => { m.disabled = true; try { await loadPage(st); } catch (e) {} render(st); };
    return;
  }
  box.innerHTML = (S.q && st.more ? '<div class="muted small" style="padding:6px 4px">Searching loaded calls — load more or pick a date to search further back.</div>' : "") +
    rows.map((r) => S.kind === "phone" ? phoneRow(r) : appRow(r)).join("");
  if (st.more) {
    const b = h('<button class="more">Load more</button>');
    b.onclick = async (e) => { e.stopPropagation(); b.disabled = true; try { await loadPage(st); } catch (err) {} render(st); };
    box.appendChild(b);
  }
  box.onclick = (e) => {
    const row = e.target.closest(".row[data-id]"); if (!row) return;
    const r = rows.find((x) => x.id === row.dataset.id);
    if (S.sel) { if (S.sel.has(r.id)) S.sel.delete(r.id); else S.sel.add(r.id); render(st); return; }
    openHistory(S.ctx, S.kind === "app" ? { name: r.contact } : { name: nameFor(r), number: r.number });
  };
  paintBar(st);
}

const pick = (r) => S.sel ? '<span class="rpick">' + (S.sel.has(r.id) ? "✓" : "") + "</span>" : "";
function contactFor(r) {
  const book = S.ctx.cache.get("contacts"); if (!book) return null;
  if (r.number) { const k = numKey(r.number); return book.find((x) => (x.numbers || []).some((n) => numKey(n) === k)) || null; }
  const n = String(r.contact || "").toLowerCase(); return n ? book.find((x) => String(x.displayName || "").toLowerCase() === n) || null : null;
}
const rowPic = (r, nm) => '<span class="call-pic">' + avatarImg(contactPhotoSrc(contactFor(r)), nm || r.number || "?", 38) + "</span>";
function phoneRow(r) {
  const [ic, col] = ICON[r.type] || ["•", "var(--muted)"];
  const nm = nameFor(r);
  const right = r.type === "missed" ? "Missed" : r.type === "rejected" ? "Rejected" : fmtDur(r.duration);
  return '<div class="row tap' + (r.deleted ? " deleted" : "") + (S.sel && S.sel.has(r.id) ? " sel" : "") + '" data-id="' + esc(r.id) + '">' + pick(r) +
    rowPic(r, nm) + '<span class="call-ic call-ic-sm" style="color:' + col + '">' + ic + "</span>" +
    '<div class="grow"><div class="t1">' + (r.important ? "⭐ " : "") + esc(nm || r.number || "Unknown") + (r.deleted ? ' <span class="del-badge">🚫 Deleted on phone</span>' : "") + "</div>" +
    '<div class="t2">' + esc(nm && r.number ? r.number + " · " : "") + esc(fmtDateTime(r.time || 0)) +
    (r.deleted && r.deletedAt ? " · deleted " + esc(fmtDateTime(r.deletedAt)) : "") + "</div></div>" +
    '<div class="r">' + esc(right) + "</div></div>";
}
function appRow(r) {
  const media = r.media === "video" ? "🎥 Video" : "🎙️ Voice";
  const dir = r.direction || "";
  const right = dir === "missed" ? "Missed" : r.duration ? fmtDur(r.duration) : r.state === "started" ? "In progress" : "—";
  return '<div class="row tap' + (r.deleted ? " deleted" : "") + (S.sel && S.sel.has(r.id) ? " sel" : "") + '" data-id="' + esc(r.id) + '">' + pick(r) + rowPic(r, r.contact) + '<span class="call-ic call-ic-sm">' + appEmoji(r.package) + "</span>" +
    '<div class="grow"><div class="t1">' + (r.important ? "⭐ " : "") + esc(r.contact || "Unknown") + (r.deleted ? ' <span class="del-badge">🚫 Deleted on phone</span>' : "") + "</div>" +
    '<div class="t2">' + esc((r.app || "") + " · " + media + (dir ? " · " + dir : "") + " · " + fmtDateTime(r.time || 0)) + "</div></div>" +
    '<div class="r">' + esc(right) + "</div></div>";
}

function paintBar(st) {
  if (!S.sel) { removeSelectBar(S.el); return; }
  const n = S.sel.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "star", label: icon("star", 15, "fill") + " Mark", disabled: !n }, { key: "unstar", label: icon("star", 15) + " Unmark", disabled: !n },
      { key: "del", label: icon("trash", 15) + " Delete", cls: "danger", disabled: !n }],
    onAction: async (a) => {
      const vis = visible(st);
      if (a === "all") { const allOn = vis.every((r) => S.sel.has(r.id)); vis.forEach((r) => allOn ? S.sel.delete(r.id) : S.sel.add(r.id)); render(st); return; }
      const rows = st.rows.filter((r) => S.sel.has(r.id));
      if (a === "star" || a === "unstar") {
        const v = a === "star";
        try { await Promise.all(rows.map((r) => setCallImportant(S.ctx.dev, S.kind, r.id, v).then(() => { r.important = v; }))); toast((v ? "Marked " : "Unmarked ") + rows.length); }
        catch (e) { toast(e.message); }
        S.ctx.cache.delete("calls:" + S.kind + ":important");
        S.sel = null; show(); return;
      }
      const imp = rows.filter((r) => r.important).length;
      if (rows.length === imp) { toast("⭐ calls are protected — unmark them first."); return; }
      if (!(await confirmBox({ title: "Delete " + (rows.length - imp) + " call" + (rows.length - imp === 1 ? "" : "s") + "?", message: "They go to the recycle bin (7 days)." + (imp ? " " + imp + " ⭐ kept." : ""), okText: "Delete" }))) return;
      try {
        const r = await deleteCalls(S.ctx.dev, rows, S.kind);
        [...S.ctx.cache.keys()].filter((k) => k.startsWith("calls:") || k === "ov_counts").forEach((k) => S.ctx.cache.delete(k));
        toast("Moved " + r.deleted + " to the recycle bin");
      } catch (e) { toast("Delete failed: " + e.message); }
      S.sel = null; show();
    },
  });
}

// ---------- one person's full history ----------
function numberVariants(num, extra) {
  const k = numKey(num), v = new Set([num]);
  if (k.length === 10) ["", "+91", "+91 ", "0", "91"].forEach((p) => v.add(p + k));
  (extra || []).forEach((x) => v.add(x));
  return [...v].filter(Boolean).slice(0, 10);
}

function histRow(c, isApp) {
  if (isApp) {
    return '<div class="row"><span class="call-ic">' + appEmoji(c.package) + '</span><div class="grow"><div class="t1">' + esc((c.app || "App") + " · " + (c.media === "video" ? "🎥 Video" : "🎙️ Voice")) +
      '</div><div class="t2">' + esc((c.direction || "") + " · " + fmtDateTime(c.time || 0)) + '</div></div><div class="r">' + esc(c.direction === "missed" ? "Missed" : c.duration ? fmtDur(c.duration) : "—") + "</div></div>";
  }
  const [ic, col] = ICON[c.type] || ["•", "var(--muted)"];
  return '<div class="row' + (c.deleted ? " deleted" : "") + '"><span class="call-ic" style="color:' + col + '">' + ic + '</span><div class="grow"><div class="t1">' +
    esc((c.type || "call").replace(/^./, (x) => x.toUpperCase())) + (c.deleted ? ' <span class="del-badge">🚫 Deleted on phone</span>' : "") + '</div><div class="t2">' +
    esc(c.number + " · " + fmtDateTime(c.time || 0)) + '</div></div><div class="r">' + esc(c.type === "missed" ? "Missed" : c.type === "rejected" ? "Rejected" : fmtDur(c.duration)) + "</div></div>";
}

/** Profile card: big photo (tap to enlarge) + every field we know about the person. */
export function profileCard(contact, display, nums, { calls = [], apps = [], msgs = [] } = {}) {
  const photo = contactPhotoSrc(contact);
  const appsUsed = [...new Set([...apps.map((a) => a.app), ...msgs.map((m) => m.app)].filter(Boolean))];
  const lastMsg = msgs.find((m) => !isDeletedText(m.text)) || msgs[0];
  const rows = [
    ["Name", esc(display || "—")],
    ["Phone numbers", (nums.length ? nums.map((n) => '<a href="tel:' + esc(n) + '">' + esc(n) + "</a>").join("<br>") : "—")],
    ["Saved in contacts", contact ? (contact.deleted ? '<span class="del-badge">🚫 Deleted from phone ' + esc(contact.deletedAt ? fmtDateTime(contact.deletedAt) : "") + "</span>" : '<span class="badge ok">Yes</span>') : '<span class="badge">No — unknown number</span>'],
    ["Apps used together", appsUsed.length ? appsUsed.map(esc).join(", ") : "Phone only"],
    ["First seen", contact && contact.firstSeen ? esc(fmtDateTime(contact.firstSeen)) : "—"],
    ["Contact last changed", contact && contact.updatedAt ? esc(fmtDateTime(contact.updatedAt)) + ' <span class="muted small">(' + esc(timeAgo(contact.updatedAt)) + ")</span>" : "—"],
    ["Last message", lastMsg ? esc(String(lastMsg.text || "📷 Photo").slice(0, 80)) + ' <span class="muted small">' + esc(fmtDateTime(lastMsg.time || 0)) + "</span>" : "—"],
  ];
  return '<div class="profile-card">' +
    (photo ? '<img class="profile-pic tap" data-bigpic="' + esc(photo) + '" src="' + esc(photo) + '" alt="" title="Tap to enlarge">' : avatar(display || nums[0] || "?", 84)) +
    '<div class="grow"><div class="profile-name">' + esc(display || nums[0] || "Unknown") + "</div>" +
    '<dl class="kv">' + rows.map(([k, v]) => "<dt>" + k + "</dt><dd>" + v + "</dd>").join("") + "</dl></div></div>";
}

/** One person's full history (address-book entry, phone calls, app calls, messages).
 *  who = {name, number} - either may be missing. Used by Calls and Contacts. */
export async function openHistory(ctx, who) {
  const name = who.name || "", number = who.number || "";
  const sh = sheet(name || number || "Unknown", loading());
  const dev = ctx.dev;
  try {
    const book = await loadContacts(ctx).catch(() => []);
    const contact = number ? book.find((c) => (c.numbers || []).some((n) => numKey(n) === numKey(number)))
      : book.find((c) => String(c.displayName || "").toLowerCase() === String(name || "").toLowerCase());
    const nums = number ? [number] : (contact ? contact.numbers || [] : []);
    const known = (S && S.rows || []).filter((x) => x.number && nums.some((n) => numKey(n) === numKey(x.number))).map((x) => x.number);
    const display = name || (contact && contact.displayName) || "";
    const [calls, apps, msgs] = await Promise.all([
      nums.length ? getDocs(query(sub(dev, "callLogs"), where("number", "in", numberVariants(nums[0], known.concat(nums.slice(1)))), limit(200)))
        .then((s) => s.docs.map((d) => d.data()).sort((a, b) => (b.time || 0) - (a.time || 0))).catch(() => []) : [],
      display ? getDocs(query(sub(dev, "appCalls"), where("contact", "==", display), limit(100))).then((s) => s.docs.map((d) => d.data()).sort((a, b) => (b.time || 0) - (a.time || 0))).catch(() => []) : [],
      display ? getDocs(query(sub(dev, "notifications"), where("conv", "==", display), limit(200))).then((s) => s.docs.map((d) => d.data()).sort((a, b) => (b.time || 0) - (a.time || 0))).catch(() => []) : [],
    ]);
    const talk = calls.reduce((a, c) => a + (c.type === "missed" ? 0 : c.duration || 0), 0) + apps.reduce((a, c) => a + (c.duration || 0), 0);
    const cnt = (t) => calls.filter((c) => c.type === t).length, del = calls.filter((c) => c.deleted).length;
    const all = calls.map((c) => c.time || 0).concat(apps.map((c) => c.time || 0));
    sh.el.innerHTML = profileCard(contact, display, nums, { calls, apps, msgs }) +
      '<div class="tiles">' +
      [["📞", calls.length, "Phone calls"], ["↙", cnt("incoming"), "Incoming"], ["↗", cnt("outgoing"), "Outgoing"], ["✕", cnt("missed"), "Missed"],
        ["📱", apps.length, "App calls"], ["⏱️", fmtDur(talk), "Talk time"], ["💬", msgs.length, "Messages"], ["🗑️", del, "Deleted on phone"]]
        .map(([i, n, l]) => '<div class="tile" style="cursor:default"><div class="tic">' + i + '</div><div class="n" style="font-size:20px">' + n + '</div><div class="l">' + l + "</div></div>").join("") + "</div>" +
      (all.length ? '<p class="muted small">First contact ' + esc(fmtDateTime(Math.min(...all))) + " · last " + esc(fmtDateTime(Math.max(...all))) + "</p>" : "") +
      (msgs.length ? '<button class="small" data-open-chat style="margin-bottom:12px">💬 Open chat (' + msgs.length + " messages)</button>" : "") +
      '<h3 class="muted small" style="text-transform:uppercase;letter-spacing:.5px">History</h3>' +
      ([...calls.map((c) => ({ t: c.time, html: histRow(c, false) })), ...apps.map((c) => ({ t: c.time, html: histRow(c, true) }))]
        .sort((a, b) => (b.t || 0) - (a.t || 0)).map((x) => x.html).join("") || '<div class="muted">No calls found.</div>');
    const pp = sh.el.querySelector("[data-bigpic]"); if (pp) pp.onclick = () => imageLightbox(pp.dataset.bigpic, display || number);
    const oc = sh.el.querySelector("[data-open-chat]");
    if (oc) oc.onclick = () => { ctx.cache.set("chatSearch", display); sh.close(); ctx.go("chats"); };
  } catch (e) { sh.el.innerHTML = errorBox(e); }
}

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

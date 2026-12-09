import { sub, getDocs, query, where, orderBy, limit, startAfter } from "../fb.js";
import { $, esc, h, thumbSrc, fmtDateTime, timeAgo, loading, empty, errorBox, toast, confirmBox, selectBar } from "../util.js";
import { restoreBin, purgeBin } from "../actions.js";
import { icon } from "../icons.js";

const PAGE = 120, TTL = 7 * 86400000;
const KINDS = [["screenshot", "🖼️ Screenshots"], ["notif", "💬 Chats"], ["call", "📞 Calls"], ["appCall", "📱 App calls"], ["other", "📍 Other"]];
let S = null;

const kindOf = (b) => (KINDS.some(([k]) => k === b.kind) ? b.kind : "other");

export async function mount(view, ctx) {
  S = { ctx, kind: "screenshot", items: [], cursor: null, more: false, sel: new Set(), el: null };
  S.el = h('<div><div class="page-h"><h2>Recycle bin</h2><span class="muted small" id="bnCount"></span><span class="sp"></span>' +
    '<button class="small danger" id="bnEmpty">Empty bin</button></div>' +
    '<p class="muted small" style="margin:-6px 0 12px">Deleted items stay here for 7 days, then are removed for good. Restore puts them back where they were.</p>' +
    '<div class="chips" id="bnKinds" style="margin-bottom:12px"></div><div id="bnBody">' + loading() + "</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);
  $("#bnKinds", S.el).onclick = (e) => { const c = e.target.closest("[data-k]"); if (c) { S.kind = c.dataset.k; S.sel.clear(); render(); } };
  $("#bnEmpty", S.el).onclick = emptyBin;
  const mine = S;
  // Like the old dashboard: anything older than 7 days is purged when the bin is opened.
  try {
    const old = await getDocs(query(sub(ctx.dev, "recycleBin"), where("deletedAt", "<", Date.now() - TTL), limit(300)));
    if (!old.empty) await purgeBin(ctx.dev, old.docs.map((d) => ({ id: d.id, ...d.data() })));
  } catch (e) {}
  if (S !== mine) return;
  try { await loadPage(); } catch (e) { $("#bnBody", S.el).innerHTML = errorBox(e); return; }
  render();
}

async function loadPage() {
  let q = query(sub(S.ctx.dev, "recycleBin"), orderBy("deletedAt", "desc"), limit(PAGE));
  if (S.cursor) q = query(q, startAfter(S.cursor));
  const snap = await getDocs(q);
  S.items = S.items.concat(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  S.cursor = snap.docs[snap.docs.length - 1] || S.cursor;
  S.more = snap.size === PAGE;
}

function render() {
  const counts = {}; S.items.forEach((b) => { const k = kindOf(b); counts[k] = (counts[k] || 0) + 1; });
  $("#bnCount", S.el).textContent = S.items.length + (S.more ? "+" : "") + " items";
  $("#bnKinds", S.el).innerHTML = KINDS.filter(([k]) => counts[k] || k === S.kind).map(([k, l]) =>
    '<span class="chip' + (S.kind === k ? " on" : "") + '" data-k="' + k + '">' + l + ' <span class="n">' + (counts[k] || 0) + "</span></span>").join("");
  const list = S.items.filter((b) => kindOf(b) === S.kind), box = $("#bnBody", S.el);
  if (!list.length) box.innerHTML = empty("🗑️", "Nothing here.");
  else if (S.kind === "screenshot") {
    const grid = h('<div class="shots"></div>');
    list.forEach((b) => {
      const on = S.sel.has(b.id), d = b.data || {};
      const cell = h('<div class="shot' + (on ? " sel" : "") + '" data-id="' + esc(b.id) + '"><img alt="" loading="lazy" decoding="async"><div class="cap"><span>' +
        esc(fmtDateTime(d.time || 0)) + '</span></div><span class="pick">' + (on ? "✓" : "") + "</span></div>");
      const img = cell.firstElementChild;
      img.onload = () => img.classList.add("ok");
      img.onerror = () => img.replaceWith(h('<div class="gone"><span>🗑️</span>Image not stored</div>'));
      const src = thumbSrc(d); if (src) img.src = src; else img.onerror();
      grid.appendChild(cell);
    });
    grid.onclick = (e) => { const c = e.target.closest(".shot"); if (c) toggle(c.dataset.id); };
    box.innerHTML = ""; box.appendChild(grid);
  } else {
    box.innerHTML = '<div class="card">' + list.map((b) => '<div class="row tap' + (S.sel.has(b.id) ? " sel" : "") + '" data-id="' + esc(b.id) + '">' +
      '<span class="rpick">' + (S.sel.has(b.id) ? "✓" : "") + '</span><div class="grow"><div class="t1">' + esc(b.label || b.kind) + '</div><div class="t2">' +
      esc((b.sub ? b.sub + " · " : "") + "deleted " + timeAgo(b.deletedAt)) + "</div></div></div>").join("") + "</div>";
    box.firstElementChild.onclick = (e) => { const r = e.target.closest(".row"); if (r) toggle(r.dataset.id); };
  }
  if (S.more) {
    const b = h('<button class="more">Load more</button>');
    b.onclick = async () => { b.disabled = true; try { await loadPage(); } catch (e) {} render(); };
    box.appendChild(b);
  }
  paintBar(list);
}

function toggle(id) { if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id); render(); }

function paintBar(list) {
  const n = S.sel.size;
  selectBar(S.el, {
    count: n,
    actions: [{ key: "all", label: "Select all" }, { key: "restore", label: icon("undo", 15) + " Restore", disabled: !n }, { key: "purge", label: icon("trash", 15) + " Delete forever", cls: "danger", disabled: !n }],
    onAction: async (a) => {
      if (a === "all") { const allOn = list.every((b) => S.sel.has(b.id)); list.forEach((b) => allOn ? S.sel.delete(b.id) : S.sel.add(b.id)); render(); return; }
      const items = S.items.filter((b) => S.sel.has(b.id));
      if (a === "purge" && !(await confirmBox({ title: "Delete " + items.length + " item" + (items.length === 1 ? "" : "s") + " forever?", message: "This cannot be undone.", okText: "Delete forever" }))) return;
      try {
        if (a === "restore") await restoreBin(S.ctx.dev, items); else await purgeBin(S.ctx.dev, items);
        const ids = new Set(items.map((b) => b.id));
        S.items = S.items.filter((b) => !ids.has(b.id)); S.sel.clear();
        [...S.ctx.cache.keys()].filter((k) => /^(hours|shots:|cnt:|ov_counts|notifs|calls:)/.test(k)).forEach((k) => S.ctx.cache.delete(k));
        toast(a === "restore" ? "Restored " + items.length : "Deleted " + items.length + " forever");
      } catch (e) { toast("Failed: " + e.message); }
      render();
    },
  });
}

async function emptyBin() {
  if (!(await confirmBox({ title: "Empty the recycle bin?", message: "Everything in the bin is deleted for good. This cannot be undone.", okText: "Empty bin" }))) return;
  const btn = $("#bnEmpty", S.el); btn.disabled = true; btn.textContent = "Emptying…";
  try {
    for (;;) {
      const snap = await getDocs(query(sub(S.ctx.dev, "recycleBin"), limit(300)));
      if (snap.empty) break;
      await purgeBin(S.ctx.dev, snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      if (snap.size < 300) break;
    }
    S.items = []; S.cursor = null; S.more = false; S.sel.clear();
    toast("Recycle bin emptied");
  } catch (e) { toast("Failed: " + e.message); }
  btn.disabled = false; btn.textContent = "Empty bin";
  render();
}

export function unmount() { document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

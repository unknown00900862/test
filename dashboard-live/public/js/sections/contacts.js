import { sub, getDocs, query, orderBy } from "../fb.js";
import { $, esc, h, avatar, avatarImg, contactPhotoSrc, fmtDateTime, timeAgo, loading, empty, errorBox, imageLightbox } from "../util.js";
import { openHistory, profileCard } from "./calls.js";

let S = null;

/** Address book for this device - loaded once per session and shared with the Calls tab. */
export async function loadContacts(ctx) {
  let c = ctx.cache.get("contacts");
  if (c) return c;
  const snap = await getDocs(sub(ctx.dev, "contacts"));
  c = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((x) => x.displayName || (x.numbers || []).length)
    .sort((a, b) => String(a.displayName || "~").localeCompare(String(b.displayName || "~")));
  ctx.cache.set("contacts", c);
  return c;
}

export async function mount(view, ctx) {
  S = { ctx, q: "", el: null };
  S.el = h('<div><div class="page-h"><h2>Contacts</h2><span class="muted" id="ctCount"></span></div>' +
    '<div class="toolbar"><input type="search" id="ctSearch" placeholder="Search name or number"></div>' +
    '<div class="card" id="ctList">' + loading("Loading contacts…") + '</div></div>');
  view.innerHTML = ""; view.appendChild(S.el);
  let t = null;
  $("#ctSearch", S.el).oninput = (e) => { clearTimeout(t); t = setTimeout(() => { S.q = e.target.value.trim().toLowerCase(); render(); }, 150); };
  try { await loadContacts(ctx); } catch (e) { $("#ctList", S.el).innerHTML = errorBox(e); return; }
  render();
}

function render() {
  if (!S) return;
  const all = S.ctx.cache.get("contacts") || [];
  const q = S.q, qd = q.replace(/\D/g, "");
  const list = !q ? all : all.filter((c) => String(c.displayName || "").toLowerCase().includes(q) ||
    (qd && (c.numbers || []).some((n) => String(n).replace(/\D/g, "").includes(qd))));
  $("#ctCount", S.el).textContent = all.length + " contacts";
  const box = $("#ctList", S.el);
  if (!list.length) { box.innerHTML = empty("👥", q ? "No contacts match." : "No contacts synced yet."); return; }
  const weekAgo = Date.now() - 7 * 86400000;
  box.innerHTML = list.slice(0, 500).map((c) =>
    '<div class="row tap' + (c.deleted ? " deleted" : "") + '" data-id="' + esc(c.id) + '">' + avatarImg(contactPhotoSrc(c), c.displayName || "?", 44) +
    '<div class="grow"><div class="t1">' + esc(c.displayName || "(no name)") + (c.deleted ? ' <span class="del-badge">🚫 Deleted on phone</span>' : "") +
    (c.firstSeen && c.firstSeen > weekAgo ? ' <span class="badge ok">New</span>' : "") + "</div>" +
    '<div class="t2">' + esc((c.numbers || []).join(" · ")) + "</div></div>" +
    '<div class="r">' + (c.updatedAt ? "updated " + esc(timeAgo(c.updatedAt)) : "") + "</div></div>").join("") +
    (list.length > 500 ? '<div class="muted small" style="padding:10px">Showing 500 of ' + list.length + " — search to narrow down.</div>" : "");
  box.onclick = (e) => { const r = e.target.closest(".row"); if (r) openContact(all.find((c) => c.id === r.dataset.id), r); };
}

async function openContact(c, row) {
  if (!c) return;
  const old = row.nextElementSibling;
  if (old && old.classList.contains("ct-detail")) { old.remove(); return; }
  const det = h('<div class="ct-detail" style="padding:10px 8px 14px 8px;border-bottom:1px solid var(--line)">' + loading() + "</div>");
  row.after(det);
  let hist = [];
  try {
    const snap = await getDocs(query(sub(S.ctx.dev, "contacts/" + c.id + "/nameHistory"), orderBy("changedAt")));
    hist = snap.docs.map((d) => d.data());
  } catch (e) {}
  det.innerHTML = profileCard(c, c.displayName, c.numbers || []) +
    '<dl class="kv"><dt>Numbers</dt><dd>' + ((c.numbers || []).map((n) => '<a href="tel:' + esc(n) + '">' + esc(n) + "</a>").join("<br>") || "—") + "</dd>" +
    "<dt>First seen</dt><dd>" + (c.firstSeen ? esc(fmtDateTime(c.firstSeen)) : "—") + "</dd>" +
    "<dt>Last change</dt><dd>" + (c.updatedAt ? esc(fmtDateTime(c.updatedAt)) : "—") + "</dd>" +
    "<dt>Name history</dt><dd>" + (hist.length > 1 ? hist.map((x) => esc(x.name) + ' <span class="muted small">' + esc(fmtDateTime(x.changedAt || 0)) + "</span>").join("<br>")
      : '<span class="muted">Never renamed</span>') + "</dd></dl>" +
    '<button class="small" data-hist style="margin-top:10px">📞 Full history: calls, app calls &amp; messages</button>';
  const bp = det.querySelector("[data-bigpic]"); if (bp) bp.onclick = (e) => { e.stopPropagation(); imageLightbox(bp.dataset.bigpic, c.displayName || ""); };
  det.querySelector("[data-hist]").onclick = () => openHistory(S.ctx, { name: c.displayName, number: (c.numbers || [])[0] });
}

export function unmount() { S = null; }

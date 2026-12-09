// Security Monitoring — shows the tamper / unauthorised-access events the app writes to
// devices/{id}/securityEvents (v1.25+), plus live device security status from the health doc.
// Read-only. Camera snapshots are shown if/when the optional (off by default) capture is enabled.
import { db, sub, getDocs, query, where, orderBy, limit } from "../fb.js";
import { $, esc, h, fmtDateTime, timeAgo, loading, empty, errorBox, toast, dateFilter, dateRange, rangeKey } from "../util.js";
import { icon } from "../icons.js";

let S = null;
const MAX = 1000;

const META = {
  pin_failed:             { ic: "🔐", label: "Wrong PIN entered", sev: "warn", cat: "pin" },
  pin_lockout:            { ic: "🔒", label: "PIN locked out", sev: "bad", cat: "pin" },
  pin_success:            { ic: "✅", label: "Correct PIN entered", sev: "ok", cat: "pin" },
  protected_screen:       { ic: "🛡️", label: "Protected screen opened", sev: "warn", cat: "tamper" },
  tamper_photo:           { ic: "📸", label: "Tamper attempt — front-camera photo", sev: "bad", cat: "tamper" },
  accessibility_disabled: { ic: "⚠️", label: "Accessibility turned OFF", sev: "bad", cat: "access" },
  accessibility_enabled:  { ic: "♿", label: "Accessibility turned on", sev: "ok", cat: "access" },
  permission_revoked:     { ic: "⛔", label: "Permission revoked", sev: "bad", cat: "perm" },
  permission_granted:     { ic: "✅", label: "Permission granted", sev: "ok", cat: "perm" },
  device_reboot:          { ic: "🔄", label: "Device rebooted", sev: "info", cat: "system" },
  monitor_restarted:      { ic: "🔁", label: "Monitoring restarted", sev: "warn", cat: "system" },
};
const metaOf = (t) => META[t] || { ic: "•", label: t || "event", sev: "info", cat: "other" };
const CATS = [["all", "All"], ["tamper", "Tamper"], ["pin", "PIN"], ["access", "Accessibility"], ["perm", "Permissions"], ["system", "System"]];

export async function mount(view, ctx) {
  S = { ctx, cat: "all", snapOnly: false, date: { k: "all" }, range: null, el: null };
  S.el = h('<div><div class="page-h"><h2>Security Monitoring</h2><span class="sp"></span>' +
    '<button class="small" id="secCsv">' + icon("download", 15) + ' CSV</button>' +
    '<button class="small ghost" id="secRefresh" title="Reload">' + icon("refresh", 16) + "</button></div>" +
    '<div class="card"><h3 style="margin:0 0 10px">Device security status</h3><div class="health" id="secStatus"></div></div>' +
    '<div class="card" style="margin-top:14px"><h3 style="margin:0 0 10px">Security events</h3>' +
    '<div class="chips" id="secCats">' + CATS.map(([k, l]) => '<span class="chip' + (k === "all" ? " on" : "") + '" data-cat="' + k + '">' + esc(l) + "</span>").join("") + "</div>" +
    '<div class="filters"><div class="chips" id="secDates"></div>' +
    '<span class="chip" id="secSnap">' + icon("camera", 14) + " With snapshot</span></div>" +
    '<div id="secBody">' + loading("Loading…") + "</div></div>" +
    '<div class="muted small" style="margin-top:10px">' + icon("camera", 13) +
    " Camera snapshots would appear here only if the optional front-camera capture is turned on (it's off). Android always shows the green camera indicator when the camera is used — capture is never hidden.</div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  $("#secCats", S.el).onclick = (e) => { const c = e.target.closest("[data-cat]"); if (!c) return; S.cat = c.dataset.cat; S.el.querySelectorAll("[data-cat]").forEach((x) => x.classList.toggle("on", x === c)); render(); };
  $("#secSnap", S.el).onclick = (e) => { S.snapOnly = !S.snapOnly; e.currentTarget.classList.toggle("on", S.snapOnly); render(); };
  $("#secRefresh", S.el).onclick = async () => { [...S.ctx.cache.keys()].filter((k) => k.startsWith("secevents")).forEach((k) => S.ctx.cache.delete(k)); await load(); };
  $("#secCsv", S.el).onclick = exportCsv;
  dateFilter($("#secDates", S.el), S.date, async (r) => { S.range = r; await load(); });

  paintStatus(ctx.device);
  await load();
}

// live device-doc updates (health) flow in here
export function onDevice(dv) { if (S) paintStatus(dv); }

function statusRow(label, on, hint) {
  const b = on === true ? '<span class="badge ok">On</span>' : on === false ? '<span class="badge bad">Off</span>' : '<span class="badge">Unknown</span>';
  return "<div><span>" + esc(label) + (on === false && hint ? '<div class="muted small">' + esc(hint) + "</div>" : "") + "</span>" + b + "</div>";
}

function paintStatus(dv) {
  const box = $("#secStatus", S.el); if (!box) return;
  const hl = (dv && dv.health) || {};
  const stale = hl.healthTime && Date.now() - hl.healthTime > 15 * 60000;
  const all = S.ctx.cache.get("secevents:" + rangeKey(null)) || S.lastEvents || [];
  const lastEv = all[0];
  box.innerHTML =
    statusRow("Accessibility (screen capture)", hl.accessibilityOn, "Re-enable Family Safety in Accessibility settings on the phone") +
    statusRow("Notification access", hl.notifAccessOn, "Grant Notification access on the phone") +
    statusRow("All-files access", hl.filesAccessOn, "Grant All-files access on the phone") +
    '<div><span>Last security check</span><span class="muted small">' + (hl.healthTime ? esc(timeAgo(hl.healthTime)) + (stale ? " — may be stale" : "") : "none yet") + "</span></div>" +
    '<div><span>Last security event</span><span class="muted small">' + (lastEv ? esc(metaOf(lastEv.type).label) + " · " + esc(timeAgo(lastEv.time)) : "none yet") + "</span></div>";
}

async function load() {
  const body = $("#secBody", S.el); if (body) body.innerHTML = loading("Loading…");
  const key = "secevents:" + rangeKey(S.range);
  let rows = S.ctx.cache.get(key);
  if (!rows) {
    try {
      let q;
      if (S.range) q = query(sub(S.ctx.dev, "securityEvents"), where("time", ">=", S.range.from), where("time", "<", S.range.to), orderBy("time", "desc"), limit(MAX));
      else q = query(sub(S.ctx.dev, "securityEvents"), orderBy("time", "desc"), limit(MAX));
      const snap = await getDocs(q);
      rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      S.ctx.cache.set(key, rows);
    } catch (e) { if (body) body.innerHTML = errorBox(e); return; }
  }
  S.lastEvents = S.ctx.cache.get("secevents:all") || rows;
  paintStatus(S.ctx.device);
  render();
}

function filtered() {
  const all = S.ctx.cache.get("secevents:" + rangeKey(S.range)) || [];
  return all.filter((e) => (S.cat === "all" || metaOf(e.type).cat === S.cat) && (!S.snapOnly || e.snapshotUrl));
}

function render() {
  const body = $("#secBody", S.el); if (!body) return;
  const list = filtered();
  if (!list.length) { body.innerHTML = empty("🛡️", "No security events" + (S.cat !== "all" || S.range || S.snapOnly ? " match this filter." : " yet. They appear here when the phone is tampered with (wrong PIN, accessibility turned off, permission revoked, reboot).")); return; }
  let out = "", lastDay = "";
  for (const e of list) {
    const day = new Date(e.time || 0).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    if (day !== lastDay) { out += '<div class="muted small sec-day">' + esc(day) + "</div>"; lastDay = day; }
    const m = metaOf(e.type);
    out += '<div class="sec-row sev-' + m.sev + '"><div class="sec-ic">' + m.ic + "</div>" +
      '<div class="grow"><div class="t1">' + esc(m.label) +
      (e.failCount ? ' <span class="badge">#' + esc(e.failCount) + "</span>" : "") +
      (e.snapshotUrl ? ' <span class="badge ok">' + icon("camera", 12) + " snapshot</span>" : "") + "</div>" +
      '<div class="t2">' + esc(e.desc || "") + "</div></div>" +
      '<div class="r muted small">' + esc(new Date(e.time || 0).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) + "</div></div>" +
      (e.snapshotUrl ? '<div class="sec-snap"><img src="' + esc(e.snapshotUrl) + '" loading="lazy"></div>' : "");
  }
  body.innerHTML = out + (list.length >= MAX ? '<div class="muted small" style="padding:10px">Showing the most recent ' + MAX + " — narrow with a date filter.</div>" : "");
}

function exportCsv() {
  const list = filtered(); if (!list.length) { toast("Nothing to export."); return; }
  const rows = [["time", "type", "severity", "description", "failCount", "permission", "source"]];
  list.forEach((e) => { const m = metaOf(e.type); rows.push([new Date(e.time || 0).toISOString(), e.type || "", m.sev, e.desc || "", e.failCount || "", e.permission || "", e.source || ""]); });
  const csv = rows.map((r) => r.map((c) => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "security-events-" + new Date().toISOString().slice(0, 10) + ".csv"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function unmount() { S = null; }

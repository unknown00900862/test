// Parent Link: Device activity history (events reported by the phone) and the audit log of
// every remote action (id, issuer, target, type, time, status, error).
import { esc, loading, empty, toast, fmtDateTime } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

const UI = { view: "events", cat: "all" };

const EV = {
  paired: ["🔗", "Device paired", "info", "device"], unenrolled: ["⛓️", "Device disconnected", "warn", "device"],
  disconnect_requested: ["✋", "Child asked to disconnect", "warn", "device"],
  app_installed: ["📥", "App installed", "info", "apps"], app_removed: ["🗑️", "App removed", "info", "apps"],
  app_updated: ["⬆️", "App updated", "info", "apps"], app_held: ["⏳", "New app waiting for approval", "warn", "apps"],
  policy_applied: ["✅", "Your settings applied", "ok", "apps"], action_executed: ["✅", "Action completed", "ok", "actions"],
  action_failed: ["⚠️", "Action failed", "bad", "actions"], launcher_changed: ["🏠", "Home screen app changed", "warn", "protect"],
  permission_changed: ["🔑", "Permission changed", "warn", "protect"], location_unavailable: ["📍", "Location sharing unavailable", "bad", "location"],
  location_disabled: ["📍", "Location turned off", "bad", "location"], location_restored: ["📍", "Location back on", "ok", "location"],
  accessibility_disabled: ["⚠️", "App Blocker (Accessibility) turned off", "bad", "protect"], accessibility_restored: ["♿", "App Blocker back on", "ok", "protect"],
  admin_disabled: ["🛡️", "Device admin removed", "bad", "protect"], shutdown: ["⏻", "Phone powered off", "warn", "device"], reboot: ["🔄", "Phone restarted", "warn", "device"],
  power_loss: ["🔋", "Power lost (battery or forced)", "warn", "device"], booted: ["📱", "Phone back online", "info", "device"],
  force_stop_suspected: ["⚠️", "Parent Link was force-stopped", "bad", "protect"], geofence_exit: ["🚪", "Left a safe place", "warn", "location"], geofence_enter: ["🏡", "Arrived at a safe place", "info", "location"],
};
const evMeta = (t) => EV[t] || ["•", t, "info", "other"];
const CATS = [["all", "All"], ["apps", "Apps"], ["protect", "Protection"], ["location", "Location"], ["device", "Device"], ["actions", "Actions"]];

export function render(ctx) {
  ctx.needActivity();
  const { body, S } = ctx;
  if (!body.querySelector("#plActBody")) {
    body.innerHTML = '<div class="card"><div class="toolbar"><div class="chips" id="plActV">' +
      '<span class="chip" data-v="events">Device activity</span><span class="chip" data-v="audit">Action audit log</span></div>' +
      '<span class="sp" style="flex:1"></span><button class="small" id="plActCsv">' + icon("download", 14) + " CSV</button></div>" +
      '<div class="chips" id="plActCats"></div><div id="plActBody" style="margin-top:8px"></div></div>';
    body.onclick = (e) => {
      const v = e.target.closest("[data-v]"); if (v) { UI.view = v.dataset.v; paintBody(ctx); return; }
      const c = e.target.closest("[data-c]"); if (c) { UI.cat = c.dataset.c; paintBody(ctx); return; }
      if (e.target.closest("#plActCsv")) exportCsv(ctx);
    };
  }
  paintBody(ctx);
}

function paintBody(ctx) {
  const { body, S } = ctx;
  body.querySelectorAll("#plActV .chip").forEach((c) => c.classList.toggle("on", c.dataset.v === UI.view));
  const cats = body.querySelector("#plActCats");
  cats.innerHTML = UI.view === "events" ? CATS.map(([k, l]) => '<span class="chip' + (k === UI.cat ? " on" : "") + '" data-c="' + k + '">' + esc(l) + "</span>").join("") : "";
  const host = body.querySelector("#plActBody");
  if (UI.view === "audit") { host.innerHTML = audit(S.actions || []); return; }
  if (S.activity === null) { host.innerHTML = loading(); return; }
  const list = S.activity.filter((e) => UI.cat === "all" || evMeta(e.type)[3] === UI.cat);
  if (!list.length) { host.innerHTML = empty("🗒️", "No activity yet."); return; }
  let out = "", last = "";
  for (const e of list) {
    const day = new Date(e.atEpochMs || 0).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
    if (day !== last) { out += '<div class="muted small sec-day">' + esc(day) + "</div>"; last = day; }
    const [ic, label, sev] = evMeta(e.type);
    out += '<div class="sec-row sev-' + sev + '"><div class="sec-ic">' + ic + '</div><div class="grow"><div class="t1">' + esc(label) + "</div>" +
      '<div class="t2">' + esc(e.detail || "") + '</div></div><div class="r muted small">' + esc(new Date(e.atEpochMs || 0).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) + "</div></div>";
  }
  host.innerHTML = out;
}

function audit(list) {
  if (!list.length) return empty("🧾", "No actions sent yet.");
  return '<div class="pl-audit"><table><thead><tr><th>Time</th><th>Action</th><th>Details</th><th>By</th><th>Status</th><th>Action ID</th></tr></thead><tbody>' +
    list.map((a) => {
      const [l, c] = D.STATUS[a.status] || [a.status || "—", ""];
      const p = a.payload || {};
      const det = [p.change, p.label || p.package, p.minutes ? p.minutes + " min" : ""].filter(Boolean).join(" · ");
      return "<tr><td>" + esc(fmtDateTime(a.issuedAtEpochMs || 0)) + "</td><td>" + esc(D.ACTION_LABEL[a.type] || a.type) + "</td>" +
        "<td>" + esc(det) + (a.error ? '<div class="pl-err">' + esc(a.error) + "</div>" : a.result ? '<div class="muted small">' + esc(a.result) + "</div>" : "") + "</td>" +
        "<td>" + esc(a.issuedByEmail || (a.issuedBy || "").slice(0, 6)) + '</td><td><span class="badge ' + c + '">' + esc(l) + "</span></td>" +
        "<td><code>" + esc((a.id || "").slice(0, 8)) + "</code></td></tr>";
    }).join("") + "</tbody></table></div>";
}

function exportCsv(ctx) {
  const S = ctx.S; let rows;
  if (UI.view === "audit") {
    rows = [["actionId", "issuedAt", "type", "status", "issuedBy", "targetDevice", "payload", "result", "error", "completedAt"]];
    (S.actions || []).forEach((a) => rows.push([a.id, new Date(a.issuedAtEpochMs || 0).toISOString(), a.type, a.status, a.issuedByEmail || a.issuedBy, a.targetDeviceId,
      JSON.stringify(a.payload || {}), a.result || "", a.error || "", a.completedAtMs ? new Date(a.completedAtMs).toISOString() : ""]));
  } else {
    rows = [["time", "type", "detail"]];
    (S.activity || []).forEach((e) => rows.push([new Date(e.atEpochMs || 0).toISOString(), e.type, e.detail || ""]));
  }
  if (rows.length < 2) { toast("Nothing to export."); return; }
  const csv = rows.map((r) => r.map((c) => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "parentlink-" + UI.view + "-" + new Date().toISOString().slice(0, 10) + ".csv"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function reset() { UI.cat = "all"; }

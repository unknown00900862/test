// Parent Link: Device permission status + supported settings + protection / disconnect.
// Everything here uses Android-authorised mechanisms. Controls that need a Device Owner–
// enrolled phone are shown disabled (with the reason) on other phones.
import { esc, toast, confirmBox, timeAgo, fmtBytes } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

const PERMS = [
  ["location", "Location", { granted: ["Allowed all the time", "ok"], foreground_only: ["Only while app open", "warn"], denied: ["Not allowed", "bad"] }],
  ["locationServices", "Location services", { true: ["On", "ok"], false: ["Off", "bad"] }],
  ["camera", "Camera", { available: ["Available (not used by Parent Link)", ""], disabled_by_parent: ["Disabled by you", "warn"], not_present: ["No camera", ""] }],
  ["microphone", "Microphone", { available: ["Available (not used by Parent Link)", ""], not_present: ["No microphone", ""] }],
  ["notifications", "Notifications", { granted: ["On", "ok"], denied: ["Off", "bad"] }],
  ["accessibility", "Accessibility (App Blocker)", { granted: ["On", "ok"], denied: ["Off — app rules not enforced", "bad"] }],
  ["usageAccess", "Usage access", { granted: ["On", "ok"], denied: ["Off — no screen-time data", "bad"] }],
  ["overlay", "Display over other apps", { granted: ["On", "ok"], denied: ["Off", "bad"] }],
  ["batteryOptimization", "Battery optimization", { unrestricted: ["Unrestricted", "ok"], restricted: ["Optimized — may pause", "warn"] }],
  ["backgroundActivity", "Background activity", { allowed: ["Allowed", "ok"], restricted: ["Restricted", "bad"] }],
  ["internet", "Internet", { wifi: ["Wi-Fi", "ok"], cellular: ["Mobile data", "ok"], ethernet: ["Ethernet", "ok"], other: ["Connected", "ok"], offline: ["Offline", "warn"] }],
  ["deviceAdmin", "Device administrator", { true: ["Active", "ok"], false: ["Not active", "warn"] }],
  ["deviceOwner", "Device Owner enrollment", { true: ["Enrolled", "ok"], false: ["Not enrolled", ""] }],
  ["launcherDefault", "Parent Link Launcher is home app", { true: ["Yes", "ok"], false: ["No", ""] }],
];

export function render(ctx) {
  const { body, child: c, cid, rules } = ctx;
  if (!c) return;
  const s = c.settings || {}, isDO = !!c.deviceOwner;
  const vault = c.vault || null;
  const perm = PERMS.map(([k, label, map]) => {
    const v = s[k]; const [l, cls] = (map && map[String(v)]) || [v == null ? "—" : String(v), ""];
    return "<div><span>" + esc(label) + '</span><span class="badge ' + cls + '">' + esc(l) + "</span></div>";
  }).join("");

  body.innerHTML =
    '<div class="grid2"><div class="card"><h3>Permissions & device settings</h3>' +
    (c.lastSyncMs ? '<p class="muted small" style="margin-top:-6px">Reported ' + esc(timeAgo(c.lastSyncMs)) + "</p>" : "") +
    '<div class="health">' + perm + "</div>" +
    '<div class="pl-actions"><button class="small" data-a="refresh_status">' + icon("refresh", 14) + " Refresh</button></div>" +
    '<p class="muted small">Permissions can only be changed on the phone; Parent Link shows your child a "Fix" button for each one.</p></div>' +

    '<div class="card"><h3>Managed settings</h3>' +
    sw("kidLauncher", "Parent Link Launcher", "Home screen that leaves hidden apps out of the app drawer." + (isDO ? " Pinned on this managed phone." : " Your child selects it as the home app."), rules.kidLauncher) +
    sw("installApproval", "Install approval", "Newly installed apps stay blocked until you approve them.", rules.installApproval) +
    sw("protectAccessibility", "Alert if App Blocker is turned off", "You're alerted and the child is reminded to turn it back on.", rules.protectAccessibility) +
    sw("protectPowerOff", "Log power off / restart", "Recorded in Activity (Android can't prevent it).", rules.protectPowerOff) +
    sw("blockUnknownSources", "Block installs from unknown sources", isDO ? "Only Play Store and trusted installers." : "Needs Device Owner enrollment.", rules.blockUnknownSources, !isDO) +
    sw("cameraDisabled", "Disable camera", isDO ? "Turns off every camera on the phone." : "Needs Device Owner enrollment.", rules.cameraDisabled, !isDO) +
    sw("lockLocation", "Keep location on", isDO ? "Location can't be switched off on the phone." : "Needs Device Owner enrollment.", rules.lockLocation, !isDO) +
    "</div></div>" +

    '<div class="card" style="margin-top:14px"><h3>Private Vault</h3>' +
    (vault
      ? '<div class="health">' +
        "<div><span>Private Vault</span>" + '<span class="badge ' + (vault.enabled ? "ok" : "") + '">' + (vault.enabled ? "Enabled (PIN set)" : "Not set up") + "</span></div>" +
        "<div><span>Storage used</span><span class=\"muted small\">" + esc(fmtBytes(vault.bytes || 0)) + "</span></div>" +
        "<div><span>Photos</span><span class=\"muted small\">" + (vault.photos || 0) + "</span></div>" +
        "<div><span>Videos</span><span class=\"muted small\">" + (vault.videos || 0) + "</span></div>" +
        "<div><span>Files</span><span class=\"muted small\">" + (vault.files || 0) + "</span></div>" +
        "<div><span>Folders</span><span class=\"muted small\">" + (vault.folders || 0) + "</span></div>" +
        "<div><span>Links</span><span class=\"muted small\">" + (vault.links || 0) + "</span></div>" +
        "<div><span>Last updated</span><span class=\"muted small\">" + (vault.updatedAtMs ? esc(timeAgo(vault.updatedAtMs)) : "—") + "</span></div></div>"
      : '<p class="muted small">The Private Vault has not been set up on this phone yet.</p>') +
    '<p class="muted small">Only item counts are shared. Private photos, videos, files and links are encrypted on the phone and are never uploaded to the dashboard.</p></div>' +

    '<div class="grid2" style="margin-top:14px"><div class="card"><h3>Device protection</h3><div class="health">' +
    "<div><span>Management</span>" + '<span class="badge ' + (isDO ? "ok" : c.adminActive ? "" : "warn") + '">' + esc(D.TIER[c.tier] || (isDO ? "Device Owner" : c.adminActive ? "Device admin" : "Standard")) + "</span></div>" +
    "<div><span>Removal protection</span><span class=\"muted small\">" + (isDO ? "Parent Link can't be uninstalled; factory reset & safe boot blocked" : c.adminActive ? "Child must deactivate admin first (you're alerted)" : "None — the child can uninstall (you'll see the phone go offline)") + "</span></div>" +
    "<div><span>Disconnect</span><span class=\"muted small\">Only you can approve it</span></div></div>" +
    '<p class="muted small">Device Owner is set up on a freshly reset phone (QR provisioning or <code>adb shell dpm set-device-owner com.proxima.parentcontrol/.device.AdminReceiver</code>). See docs/DEVICE_OWNER.md in the Parent Link project.</p></div>' +

    '<div class="card"><h3>Remote actions</h3><div class="pl-actions wrap">' +
    btn("lock_now", "lock", "Lock now") + btn("pause", "clock", "Pause 1 hour") + btn("resume", "check", "Resume") +
    btn("refresh_apps", "apps", "Refresh apps") + btn("sync_rules", "refresh", "Sync settings") + "</div>" +
    '<h3 style="margin-top:16px">Disconnect</h3><p class="muted small">Removes every Parent Link rule from the phone, releases Device Owner / admin, stops reporting and unpairs it. History stays here.</p>' +
    '<div class="pl-actions wrap"><button class="small danger" data-x="unenroll">' + icon("link", 14) + " Disconnect phone</button>" +
    '<button class="small" data-x="repair">' + icon("refresh", 14) + " Pair a new phone</button>" +
    '<button class="small ghost" data-x="delete">' + icon("trash", 14) + " Delete record</button></div></div></div>";

  body.onchange = async (e) => {
    const t = e.target.closest("[data-sw]"); if (!t) return;
    const key = t.dataset.sw, on = e.target.checked;
    try { await D.setRule(cid, [key], on, { change: t.dataset.label + (on ? " on" : " off") }); toast(t.dataset.label + (on ? " on" : " off") + " — waiting for the phone to confirm"); }
    catch (err) { toast("Couldn't save: " + err.message); e.target.checked = !on; }
  };
  body.onclick = async (e) => {
    const a = e.target.closest("[data-a]");
    if (a) {
      const type = a.dataset.a;
      if (type === "pause") {
        await D.setRule(cid, ["pausedUntilEpochMs"], Date.now() + 3600000, { change: "Pause 1 hour" });
        await D.sendAction(cid, D.A.PAUSE); toast("Paused for 1 hour"); return;
      }
      if (type === "resume") {
        await D.setRule(cid, ["pausedUntilEpochMs"], 0, { change: "Resume" });
        await D.sendAction(cid, D.A.RESUME); toast("Resumed"); return;
      }
      if (type === "lock_now" && !(await confirmBox({ title: "Lock the phone now?", message: "Needs Device admin or Device Owner on the phone.", okText: "Lock", danger: false }))) return;
      await D.sendAction(cid, type); toast((D.ACTION_LABEL[type] || type) + " sent"); return;
    }
    const x = e.target.closest("[data-x]"); if (!x) return;
    if (x.dataset.x === "unenroll") {
      if (!(await confirmBox({ title: "Disconnect " + (c.displayName || "this phone") + "?", message: "All Parent Link rules are removed from the phone and it stops reporting. You can pair it again later.", okText: "Disconnect" }))) return;
      await D.sendAction(cid, D.A.UNENROLL); toast("Disconnect sent — it completes when the phone is online");
    } else if (x.dataset.x === "repair") {
      ctx.repair();
    } else if (x.dataset.x === "delete") {
      if (!(await confirmBox({ title: "Delete this device record?", message: "Its apps, requests, locations and activity history are deleted permanently. Disconnect the phone first if it's still connected.", okText: "Delete" }))) return;
      try { await D.deleteChildData(cid); toast("Device record deleted"); } catch (err) { toast("Couldn't delete: " + err.message); }
    }
  };
}

function sw(key, label, desc, on, disabled) {
  return '<label class="pl-ctl' + (disabled ? " off" : "") + '" data-sw="' + key + '" data-label="' + esc(label) + '"><div class="grow"><div class="t1">' + esc(label) +
    '</div><div class="muted small">' + esc(desc) + '</div></div><span class="pl-switch"><input type="checkbox"' + (on ? " checked" : "") + (disabled ? " disabled" : "") + "><span></span></span></label>";
}
const btn = (a, ic, l) => '<button class="small" data-a="' + a + '">' + icon(ic, 14) + " " + esc(l) + "</button>";

export function reset() {}

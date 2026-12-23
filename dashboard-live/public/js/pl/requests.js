// Parent Link: Installation requests, Uninstallation requests, time & disconnect requests.
import { esc, empty, toast, confirmBox, timeAgo, fmtDateTime } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

const TYPE = { install: "Installation approval", time: "More time / app access", disconnect: "Disconnect phone" };

export function render(ctx) {
  const { body, S, cid } = ctx;
  const reqs = S.requests || [];
  const pending = reqs.filter((r) => r.status === "pending");
  const done = reqs.filter((r) => r.status !== "pending").slice(0, 30);
  const uninstalls = (S.actions || []).filter((a) => a.type === "uninstall_app");

  body.innerHTML =
    '<div class="card"><h3>Waiting for you · ' + pending.length + "</h3>" +
    (pending.length ? pending.map(reqRow).join("") : empty("✅", "No pending requests.")) + "</div>" +
    '<div class="card"><h3>Installation requests</h3><p class="muted small" style="margin-top:-6px">' +
    (ctx.rules.installApproval ? "Install approval is <b>on</b>: new apps are blocked until you approve them." :
      'Install approval is <b>off</b>. Turn it on so newly installed apps wait for you. <button class="small" data-ia="1">Turn on</button>') + "</p>" +
    histRows(reqs.filter((r) => r.type === "install")) + "</div>" +
    '<div class="card"><h3>Uninstallation requests</h3>' +
    (uninstalls.length ? uninstalls.map((a) => {
      const [l, c] = D.STATUS[a.status] || [a.status, ""];
      return '<div class="row"><div class="grow"><div class="t1">' + esc((a.payload && (a.payload.label || a.payload.package)) || "App") + "</div>" +
        '<div class="t2">' + esc((a.payload && a.payload.package) || "") + " · requested " + esc(timeAgo(a.issuedAtEpochMs)) + " by " + esc(a.issuedByEmail || "parent") +
        (a.error ? " · " + esc(a.error) : a.result ? " · " + esc(a.result) : "") + "</div></div>" +
        '<span class="badge ' + c + '">' + esc(l) + "</span></div>";
    }).join("") : '<div class="muted small" style="padding:6px">No uninstall requests yet. Open an app under Installed apps → Request uninstall.</div>') + "</div>" +
    '<div class="card"><h3>History</h3>' + histRows(done.filter((r) => r.type !== "install")) + "</div>";

  body.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.ia) { await D.setRule(cid, ["installApproval"], true, { change: "Install approval on" }); toast("Install approval turned on"); return; }
    const r = reqs.find((x) => x.id === b.dataset.r); if (!r) return;
    try { await decide(ctx, r, b.dataset.do); } catch (err) { toast("Couldn't save: " + err.message); }
  };
}

function reqRow(r) {
  const type = r.type || "time";
  const what = type === "install" ? (r.label || r.packageName) + " was installed"
    : type === "disconnect" ? "Asked you to disconnect this phone from Parent Link"
      : r.message || ("Asked for " + (r.minutes || 30) + " more minutes");
  let btns = "";
  if (type === "install") {
    btns = '<button class="small primary" data-r="' + r.id + '" data-do="approve">Approve</button>' +
      '<button class="small" data-r="' + r.id + '" data-do="deny">Keep blocked</button>' +
      '<button class="small danger" data-r="' + r.id + '" data-do="deny_uninstall">Deny & uninstall</button>';
  } else if (type === "disconnect") {
    btns = '<button class="small danger" data-r="' + r.id + '" data-do="unenroll">Approve & disconnect</button>' +
      '<button class="small" data-r="' + r.id + '" data-do="deny">Decline</button>';
  } else {
    btns = '<button class="small primary" data-r="' + r.id + '" data-do="bonus">+' + (r.minutes || 30) + " min</button>" +
      (r.packageName ? '<button class="small" data-r="' + r.id + '" data-do="allow_app">Allow app</button>' : "") +
      '<button class="small" data-r="' + r.id + '" data-do="deny">Decline</button>';
  }
  return '<div class="row pl-req"><span class="pl-req-ic">' + icon(type === "install" ? "download" : type === "disconnect" ? "link" : "clock", 18) + "</span>" +
    '<div class="grow"><div class="t1">' + esc(what) + '</div><div class="t2">' + esc(TYPE[type] || type) + " · " + esc(timeAgo(r.atEpochMs)) +
    (r.packageName ? " · " + esc(r.packageName) : "") + '</div></div><div class="pl-actions">' + btns + "</div></div>";
}

function histRows(list) {
  if (!list.length) return '<div class="muted small" style="padding:6px">Nothing yet.</div>';
  return list.map((r) => {
    const c = r.status === "approved" ? "ok" : r.status === "denied" ? "bad" : "warn";
    return '<div class="row"><div class="grow"><div class="t1">' + esc(r.label || r.message || TYPE[r.type] || "Request") + '</div><div class="t2">' +
      esc(TYPE[r.type || "time"] || "") + " · " + esc(fmtDateTime(r.atEpochMs || 0)) + (r.resolvedAtMs ? " · decided " + esc(timeAgo(r.resolvedAtMs)) : "") + "</div></div>" +
      '<span class="badge ' + c + '">' + esc(r.status) + "</span></div>";
  }).join("");
}

async function decide(ctx, r, what) {
  const cid = ctx.cid, pkg = r.packageName, label = r.label || pkg;
  switch (what) {
    case "approve":
      await D.setPkgInList(cid, "approvedPackages", pkg, true, label);
      await D.resolveRequest(cid, r.id, true); toast(label + " approved"); break;
    case "deny":
      if (r.type === "install") await D.setPkgInList(cid, "blockedPackages", pkg, true, label);
      await D.resolveRequest(cid, r.id, false); toast("Declined"); break;
    case "deny_uninstall":
      if (!(await confirmBox({ title: "Uninstall " + label + "?", message: "It stays blocked, and the phone is asked to remove it (your child confirms unless the phone is Device Owner–managed).", okText: "Uninstall" }))) return;
      await D.setPkgInList(cid, "blockedPackages", pkg, true, label);
      await D.sendAction(cid, D.A.UNINSTALL_APP, { package: pkg, label });
      await D.resolveRequest(cid, r.id, false); toast("Uninstall requested"); break;
    case "bonus":
      await D.grantBonus(cid, r.minutes || 30);
      await D.resolveRequest(cid, r.id, true); toast("+" + (r.minutes || 30) + " minutes granted"); break;
    case "allow_app":
      for (const l of ["blockedPackages", "hiddenPackages"]) if ((ctx.rules[l] || []).includes(pkg)) await D.setPkgInList(cid, l, pkg, false, label);
      if ((ctx.rules.appLimits || {})[pkg]) await D.setPkgMap(cid, "appLimits", pkg, null, label);
      if ((ctx.rules.appSchedules || {})[pkg]) await D.setPkgMap(cid, "appSchedules", pkg, null, label);
      await D.setPkgInList(cid, "approvedPackages", pkg, true, label);
      await D.resolveRequest(cid, r.id, true); toast(label + " allowed"); break;
    case "unenroll":
      if (!(await confirmBox({ title: "Disconnect this phone?", message: "All Parent Link rules are removed from the phone, Device Owner/admin is released, and it stops reporting. History stays here.", okText: "Disconnect" }))) return;
      await D.sendAction(cid, D.A.UNENROLL);
      await D.resolveRequest(cid, r.id, true); toast("Disconnect sent — it completes when the phone is online"); break;
  }
}

export function reset() {}

// Parent Link: Cloud files — vault content the child explicitly chose to sync (opt-in).
// Shows metadata, image previews, video playback and downloads. Nothing here is local-only
// vault content: only files uploaded via the child's authorized cloud sync appear.
import { $, esc, h, loading, empty, toast, confirmBox, timeAgo, fmtBytes, fmtDateTime } from "../util.js";
import { icon } from "../icons.js";
import * as D from "./data.js";

const UI = { filter: "all" };
const FILTERS = [["all", "All"], ["PHOTO", "Photos"], ["VIDEO", "Videos"], ["FILE", "Documents"]];
const KIND = { PHOTO: "🖼️", VIDEO: "🎞️", FILE: "📄", LINK: "🔗" };

export function render(ctx) {
  const { body, S, cid, child } = ctx;
  if (!S.unsub.cloud) {
    S.cloud = null;
    S.unsub.cloud = D.watchCloud(cid, (f) => { if (S && S.cid === cid) { S.cloud = f; paint(ctx); } },
      (e) => { if (S) { S.cloud = []; S.cloudErr = e; paint(ctx); } });
  }
  paint(ctx);
}

function paint(ctx) {
  const { body, S, child } = ctx;
  const vc = child && child.vaultCloud;
  if (!body.querySelector("#plCloudBody")) {
    body.innerHTML =
      '<div class="card"><h3>Cloud sync status</h3><div class="health" id="plCloudStat"></div>' +
      '<p class="muted small">Files appear here only after your child turns on Cloud sync in Parent Link and selects categories. Personal content stays private unless they choose to sync it.</p></div>' +
      '<div class="card"><div class="toolbar"><div class="chips" id="plCloudF"></div></div><div id="plCloudBody">' + loading() + "</div></div>";
    body.onclick = (e) => {
      const f = e.target.closest("[data-f]"); if (f) { UI.filter = f.dataset.f; paint(ctx); return; }
      const dl = e.target.closest("[data-dl]"); if (dl) return openFile(S, dl.dataset.dl);
      const del = e.target.closest("[data-del]"); if (del) return removeFile(ctx, del.dataset.del);
    };
  }
  $("#plCloudStat", body).innerHTML =
    row("Cloud sync", vc ? '<span class="badge ok">On · ' + (vc.uploaded || 0) + " files</span>" : '<span class="badge">Not enabled</span>') +
    row("Cloud storage used", fmtBytes((vc && vc.cloudBytes) || 0)) +
    row("Last upload", vc && vc.lastSyncMs ? esc(timeAgo(vc.lastSyncMs)) : "—");
  $("#plCloudF", body).innerHTML = FILTERS.map(([k, l]) => '<span class="chip' + (UI.filter === k ? " on" : "") + '" data-f="' + k + '">' + esc(l) + "</span>").join("");

  const host = $("#plCloudBody", body);
  if (S.cloud === null) { host.innerHTML = loading(); return; }
  if (S.cloudErr) { host.innerHTML = empty("🔒", "Couldn't load cloud files. Publish the Parent Link storage & firestore rules, then reload."); return; }
  const list = S.cloud.filter((f) => UI.filter === "all" || f.kind === UI.filter);
  if (!list.length) { host.innerHTML = empty("☁️", "No synced files yet."); return; }
  host.innerHTML = list.map((f) =>
    '<div class="row pl-cloud"><span class="pl-req-ic">' + (KIND[f.kind] || "📄") + "</span>" +
    '<div class="grow"><div class="t1">' + esc(f.name || f.id) + "</div>" +
    '<div class="t2">' + esc(f.kind || "") + " · " + fmtBytes(f.bytes || 0) + (f.uploadedAtMs ? " · " + esc(timeAgo(f.uploadedAtMs)) : "") + (f.relativePath ? " · " + esc(f.relativePath) : "") + "</div></div>" +
    '<button class="small" data-dl="' + esc(f.id) + '">' + icon("download", 14) + " Open</button>" +
    '<button class="small ghost" data-del="' + esc(f.id) + '" title="Delete cloud copy">' + icon("trash", 14) + "</button></div>"
  ).join("");
}

const row = (k, v) => "<div><span>" + esc(k) + '</span><span class="muted small">' + v + "</span></div>";

async function openFile(S, id) {
  const f = (S.cloud || []).find((x) => x.id === id); if (!f) return;
  try {
    const url = await D.cloudFileUrl(f);
    if (f.kind === "PHOTO") showMedia('<img src="' + esc(url) + '" style="max-width:100%;max-height:70vh;border-radius:12px">', f.name);
    else if (f.kind === "VIDEO") showMedia('<video src="' + esc(url) + '" controls autoplay style="max-width:100%;max-height:70vh;border-radius:12px"></video>', f.name);
    else window.open(url, "_blank", "noopener");
  } catch (e) { toast("Couldn't open: " + (e.code || e.message)); }
}

function showMedia(inner, title) {
  const m = h('<div class="modal"><div class="sheet wide"><div class="sheet-h"><h3>' + esc(title || "File") + '</h3><button class="ghost small" data-x>✕</button></div><div class="sheet-b" style="text-align:center">' + inner + "</div></div></div>");
  m.onclick = (e) => { if (e.target === m || e.target.closest("[data-x]")) m.remove(); };
  document.body.appendChild(m);
}

async function removeFile(ctx, id) {
  const f = (ctx.S.cloud || []).find((x) => x.id === id); if (!f) return;
  if (!(await confirmBox({ title: "Delete the cloud copy of " + (f.name || "this file") + "?", message: "This removes it from cloud storage and the dashboard. The copy in your child's vault on the phone is not affected.", okText: "Delete" }))) return;
  try { await D.deleteCloudFile(ctx.cid, f); toast("Cloud copy deleted"); } catch (e) { toast("Couldn't delete: " + (e.code || e.message)); }
}

export function reset() { UI.filter = "all"; }

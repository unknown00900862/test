// "Listen" — turn the phone's microphone on from here and hear what's around it, a few seconds
// behind live, and keep a recording. The phone records the mic in ~15-second pieces, uploads each
// one the moment it's done, and deletes it from the phone. Call recordings (auto) live in the
// Audio & video page; this page is the live / on-demand microphone.
import { db, sub, doc, onSnapshot, getDocs, query, where, orderBy, limit } from "../fb.js";
import { $, esc, h, fmtTime, fmtTimeSec, fmtDateTime, timeAgo, fmtDur, loading, empty, errorBox, toast, confirmBox, cldMediaOrig } from "../util.js";
import { sendCommand, setDeviceFields, binMedia } from "../actions.js";
import { icon } from "../icons.js";

let S = null;

export async function mount(view, ctx) {
  S = { ctx, el: null, unsub: null, clips: [], session: null, autoplay: true, played: new Set() };
  S.el = h('<div><div class="page-h"><h2>Listen</h2><span class="sp"></span><span class="muted small" id="lnState"></span></div>' +
    '<div class="card"><div class="listen-top"><button class="mic-btn" id="lnToggle"><span class="mic-ring"></span>' + icon("mic", 30) + '</button>' +
    '<div class="grow"><div id="lnBig" style="font-size:17px;font-weight:700">Microphone is off</div>' +
    '<div class="muted small" id="lnHint">Tap to start listening. The phone records the microphone in short pieces and uploads them; you hear it a few seconds behind live. It works with the screen off and does not turn the screen on, and there’s no pop-up when it starts or stops. Note: Android itself shows a small microphone dot in the status bar while any app records — no app can remove that.</div>' +
    '<div class="row-btns" style="margin-top:10px"><label class="muted small" style="display:flex;align-items:center;gap:6px">Record for <select id="lnDur">' +
    [[120,"2 minutes"],[300,"5 minutes"],[600,"10 minutes"],[1800,"30 minutes"],[3600,"1 hour"],[0,"Until I stop"]].map(([v,l])=>'<option value="'+v+'"'+(v===300?" selected":"")+'>'+l+"</option>").join("") + "</select></label>" +
    '<button class="small" id="lnOnce">⏺ Record</button>' +
    '<label class="chip" style="cursor:pointer"><input type="checkbox" id="lnAuto" checked style="width:auto;margin-right:6px">Auto-play new audio</label></div></div></div></div>' +
    '<div class="card"><h3>This session</h3><div id="lnClips">' + empty("🎙️", "No live audio yet. Turn the microphone on above.") + "</div></div>" +
    '<div class="card"><h3>Earlier live recordings</h3><div id="lnOld">' + loading() + "</div></div></div>");
  view.innerHTML = ""; view.appendChild(S.el);

  $("#lnToggle", S.el).onclick = toggle;
  $("#lnOnce", S.el).onclick = recordOnce;
  $("#lnAuto", S.el).onchange = (e) => { S.autoplay = e.target.checked; };
  $("#lnDur", S.el).onchange = () => {};

  // Live view of the newest live-mic clips (client-side filter avoids a composite index).
  S.unsub = onSnapshot(query(sub(ctx.dev, "media"), orderBy("time", "desc"), limit(40)), (snap) => {
    if (!S || !snap || !snap.docs) return;
    const live = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => m.source === "live");
    if (live.length) S.session = live[0].session || S.session;
    S.clips = live.filter((m) => (m.session || "") === (S.session || "")).sort((a, b) => (a.seq || a.time || 0) - (b.seq || b.time || 0));
    renderClips();
  }, () => {});

  S.unsubDev = onSnapshot(doc(db, "devices", ctx.dev), (d) => { if (S) { S.device = d.data() || {}; paintState(); } }, () => {});
  loadOld();
  paintState();
}

function micOn() { const st = S.device && S.device.micState; const at = S.device && S.device.micStateAt; return st === "recording" && at && Date.now() - at < 90000; }

function paintState() {
  const on = micOn(), big = $("#lnBig", S.el), hint = $("#lnHint", S.el);
  const perm = (S.device && S.device.health || {}).micPerm;
  $("#lnToggle", S.el).classList.toggle("on", on);
  $("#lnToggle", S.el).disabled = perm === false;
  const permBadge = perm === true ? '<span class="badge ok">🎤 Mic allowed</span>' : perm === false ? '<span class="badge bad">🎤 Mic not allowed</span>' : '<span class="badge">🎤 Mic unknown</span>';
  $("#lnState", S.el).innerHTML = (on ? '<span class="badge ok">● Live</span> ' : (S.pending ? '<span class="badge warn">starting…</span> ' : "")) + permBadge;
  if (big) big.textContent = on ? "🔴 Listening now" : S.pending ? "Starting the microphone…" : "Microphone is off";
  const dv = S.device || {};
  if (hint && dv.health && dv.health.micPerm === false) hint.innerHTML = '<b style="color:#e5484d">The phone hasn’t granted microphone permission yet.</b> Open Family Safety on the phone and allow the microphone, then try again.';
}

async function toggle() {
  const on = micOn();
  try {
    if (on) { await sendCommand(S.ctx.dev, { type: "mic", action: "stop" }); S.pending = false; toast("Stopping…"); }
    else { S.pending = true; S.played = new Set(); await sendCommand(S.ctx.dev, { type: "mic", action: "start" }); toast("Starting the microphone… first audio in ~20 s"); }
    paintState();
  } catch (e) { toast(e.message); }
}

async function recordOnce() {
  const secs = +($("#lnDur", S.el).value || 300);
  try {
    if (secs === 0) { await sendCommand(S.ctx.dev, { type: "mic", action: "start" }); toast("Listening — recording until you stop"); }
    else { await sendCommand(S.ctx.dev, { type: "mic", action: "once", seconds: secs }); toast("Recording " + ($("#lnDur", S.el).selectedOptions[0].text) + " — clips appear below as they upload"); }
    S.pending = true; S.played = new Set(); paintState();
  } catch (e) { toast(e.message); }
}

function renderClips() {
  const box = $("#lnClips", S.el); if (!box) return;
  if (S.pending && S.clips.length) S.pending = false;
  if (!S.clips.length) { box.innerHTML = empty("🎙️", S.pending ? "Starting… the first clip will appear here." : "No live audio in this session yet."); return; }
  const total = S.clips.reduce((a, c) => a + (c.durationSec || 0), 0);
  box.innerHTML = '<div class="muted small" style="margin-bottom:8px">' + S.clips.length + " clip" + (S.clips.length === 1 ? "" : "s") + " · about " + fmtDur(total) + " · newest " + esc(fmtTimeSec(S.clips[S.clips.length - 1].time || 0)) + "</div>" +
    '<audio id="lnPlayer" controls style="width:100%;margin-bottom:10px"></audio>' +
    S.clips.map((c, i) => '<div class="row tap" data-i="' + i + '"><span class="call-ic">' + (S.played.has(c.id) ? "▶" : "🔵") + '</span><div class="grow"><div class="t1">Clip ' + (i + 1) + " · " + esc(fmtTimeSec(c.time || 0)) + '</div><div class="t2">' + fmtDur(c.durationSec || 0) + (c.aiTranscript ? " · 📝 " + esc(String(c.aiTranscript).slice(0, 60)) : "") + "</div></div></div>").join("");
  const player = $("#lnPlayer", box);
  // Auto-play newly arrived clips in order.
  if (S.autoplay) {
    const next = S.clips.find((c) => !S.played.has(c.id) && (c.cldId || c.chunks));
    if (next && (!S.playingId || player.ended || player.paused && S.playingId !== next.id) && player.dataset.id !== next.id) playClip(next, player);
  }
  box.onclick = (e) => { const r = e.target.closest("[data-i]"); if (!r) return; const c = S.clips[+r.dataset.i]; if (c) playClip(c, player, true); };
  player.onended = () => { if (!S.autoplay) return; const cur = S.clips.findIndex((c) => c.id === player.dataset.id); const nx = S.clips.slice(cur + 1).find((c) => c.cldId || c.chunks); if (nx) playClip(nx, player); };
}

async function playClip(c, player, manual) {
  S.playingId = c.id; S.played.add(c.id); player.dataset.id = c.id;
  try {
    const src = c.cldId ? cldMediaOrig(c) : await blobUrl(c);
    player.src = src; if (manual || S.autoplay) player.play().catch(() => {});
    renderMark();
  } catch (e) { if (manual) toast("Couldn't load this clip"); }
}
function renderMark() { const box = $("#lnClips", S.el); if (!box) return; box.querySelectorAll("[data-i]").forEach((r) => { const c = S.clips[+r.dataset.i]; const ic = r.querySelector(".call-ic"); if (ic) ic.textContent = c && S.played.has(c.id) ? (c.id === S.playingId ? "🔊" : "▶") : "🔵"; }); }

async function blobUrl(c) {
  if (c._url) return c._url;
  const { b64ToBytes } = await import("../util.js");
  const snap = await getDocs(query(sub(S.ctx.dev, "media/" + c.id + "/parts"), orderBy("i")));
  const bufs = snap.docs.map((d) => d.data().b64).filter(Boolean).map(b64ToBytes);
  const total = bufs.reduce((a, b) => a + b.length, 0), all = new Uint8Array(total);
  let off = 0; bufs.forEach((b) => { all.set(b, off); off += b.length; });
  c._url = URL.createObjectURL(new Blob([all], { type: c.mime || "audio/mp4" }));
  return c._url;
}

async function loadOld() {
  const box = $("#lnOld", S.el);
  try {
    const snap = await getDocs(query(sub(S.ctx.dev, "media"), orderBy("time", "desc"), limit(120)));
    const live = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => m.source === "live");
    const bySession = new Map();
    live.forEach((m) => { const k = m.session || m.id; if (!bySession.has(k)) bySession.set(k, { session: k, clips: [], time: 0 }); const g = bySession.get(k); g.clips.push(m); g.time = Math.max(g.time, m.time || 0); });
    const sessions = [...bySession.values()].filter((g) => g.session !== S.session).sort((a, b) => b.time - a.time);
    if (!S) return;
    if (!sessions.length) { box.innerHTML = empty("🗂️", "No earlier live recordings."); return; }
    box.innerHTML = sessions.map((g) => { const total = g.clips.reduce((a, c) => a + (c.durationSec || 0), 0);
      return '<div class="row tap" data-session="' + esc(g.session) + '"><span class="call-ic">🎙️</span><div class="grow"><div class="t1">' + esc(fmtDateTime(g.time)) + '</div><div class="t2">' + g.clips.length + " clips · " + fmtDur(total) + " · " + esc(timeAgo(g.time)) + "</div></div><div class=\"r\"><button class=\"small\" data-play>▶ Play</button></div></div>"; }).join("");
    box.onclick = (e) => { const r = e.target.closest("[data-session]"); if (!r) return; const g = sessions.find((x) => x.session === r.dataset.session); if (!g) return; S.session = g.session; S.played = new Set(); S.clips = g.clips.sort((a, b) => (a.seq || a.time || 0) - (b.seq || b.time || 0)); renderClips(); S.el.scrollIntoView({ block: "start" }); };
  } catch (e) { if (S) box.innerHTML = errorBox(e); }
}

export function unmount() { if (S && S.unsub) S.unsub(); if (S && S.unsubDev) S.unsubDev(); document.querySelectorAll(".modal").forEach((x) => x.remove()); S = null; }

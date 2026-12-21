// Who / where / when for an audio or video file the phone uploaded (media collection).
//   mediaSource(m)  - free: app, kind of source (Status / Sent / Received / Voice note / Camera …),
//                     direction and the date in the file name, all from the file's path + name.
//   findSender(ctx, m) - 1-2 small reads: the chat message that delivered the file (notifications
//                     within minutes of the file being saved), else the chat open on screen.
import { sub, getDocs, query, where, orderBy, limit } from "./fb.js";
import { eventsRange } from "./evstore.js";
import { notifConv, isOutgoing } from "./util.js";

const APP_BY_PATH = [
  [/com\.whatsapp\.w4b|whatsapp business/i, "WhatsApp Business", "com.whatsapp.w4b"],
  [/whatsapp/i, "WhatsApp", "com.whatsapp"],
  [/telegram/i, "Telegram", "org.telegram.messenger"],
  [/instagram/i, "Instagram", "com.instagram.android"],
  [/snapchat/i, "Snapchat", "com.snapchat.android"],
  [/messenger|facebook/i, "Facebook", "com.facebook.orca"],
  [/dcim\/camera|\/camera\//i, "Camera", ""],
  [/screenrecord|screen recordings/i, "Screen recording", ""],
  [/download/i, "Downloads", ""],
  [/recordings|callrecord|jemrec/i, "Recordings", ""],
];

/** Everything the path and file name tell us. */
export function mediaSource(m) {
  // Clips THIS app recorded (call / live mic) carry an explicit source - no path guessing needed.
  if (m.source === "call") return { app: m.callKind === "app" ? (m.callApp || "App call") : "Phone call", pkg: "", src: "Call recording", dir: "self", icon: "📞", nameDate: null, fileNo: null, folder: "", recorded: true, callWith: m.callWith || "" };
  if (m.source === "live") return { app: "Live mic", pkg: "", src: "Remote microphone", dir: "self", icon: "🎙️", nameDate: null, fileNo: null, folder: "", recorded: true };
  const path = String(m.relativePath || "") + "/" + String(m.fileName || "");
  const name = String(m.fileName || "");
  let app = m.app && !/^\d+$/.test(m.app) ? m.app : "", pkg = "";
  for (const [re, a, p] of APP_BY_PATH) if (re.test(path) || (app && re.test(app))) { if (!app || /^\d+$/.test(app)) app = a; pkg = pkg || p; break; }
  if (!app) app = "Phone storage";
  let src = "", dir = null, icon = m.kind === "video" ? "🎬" : "🎧";
  if (/\.statuses/i.test(path)) { src = "Status update"; dir = "in"; icon = "📢"; }
  else if (/\/sent\//i.test(path)) { src = "Sent by the child"; dir = "out"; }
  else if (/\/private\//i.test(path)) { src = "Saved privately"; }
  else if (/voice notes|\bptt-/i.test(path)) { src = "Voice note"; icon = "🎤"; }
  else if (/whatsapp video|telegram video|whatsapp audio|telegram audio|whatsapp animated gifs/i.test(path)) { src = "Received in a chat"; dir = "in"; }
  else if (app === "Camera") { src = "Recorded with the camera"; dir = "self"; icon = "📹"; }
  else if (app === "Screen recording") { src = "Screen recording"; dir = "self"; icon = "📱"; }
  else if (app === "Downloads") { src = "Downloaded"; }
  else if (app === "Recordings") { src = "Recording"; dir = "self"; icon = "🎙️"; }
  else src = "Saved on the phone";
  // WhatsApp names carry the date: VID-20260914-WA0001.mp4 / PTT-20261212-WA0003.opus / AUD-…
  let nameDate = null;
  const md = name.match(/(?:VID|PTT|AUD|IMG|VIDEO|AUDIO|REC|Screenrecorder|Screen_Recording)[-_]?(\d{4})(\d{2})(\d{2})/i) || name.match(/(\d{4})[-_]?(\d{2})[-_]?(\d{2})[-_]\d{2}/);
  if (md) { const d = new Date(+md[1], +md[2] - 1, +md[3], 12); if (d.getFullYear() > 2010 && d.getFullYear() < 2100) nameDate = d.getTime(); }
  const fileNo = (name.match(/-WA(\d{4})/i) || [])[1];
  return { app, pkg, src, dir, icon, nameDate, fileNo: fileNo ? +fileNo : null, folder: String(m.relativePath || "").replace(/\/[^/]*$/, "") };
}

const MEDIA_HINT = { video: /video|🎥|📹|🎞|gif|reel|clip/i, audio: /voice|audio|🎤|🎵|🎙|ptt|song|music/i };

/** The chat message that delivered this file, else the chat that was open on screen when it was
 *  saved. Returns {conv, sender, group, caption, msgTime, how: "notification"|"screen", likely}. */
export async function findSender(ctx, m) {
  const key = "msender:" + m.id;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  const p = (async () => {
    const info = mediaSource(m), t = m.mtime || m.time || 0;
    if (!t) return null;
    if (m.source === "live") return null;
    if (m.source === "call") {
      // Match the recording to the call it came from (call log for phone, appCalls for VoIP), by time.
      try {
        const coll = m.callKind === "app" ? "appCalls" : "callLogs";
        const snap = await getDocs(query(sub(ctx.dev, coll), where("time", ">=", t - 20 * 60000), where("time", "<=", t + 60000), orderBy("time", "desc"), limit(40)));
        const c = snap.docs.map((d) => d.data()).sort((a, b) => Math.abs((a.time || 0) - t) - Math.abs((b.time || 0) - t))[0];
        if (c) return { conv: c.name || c.contact || c.number || m.callWith || "", sender: c.name || c.contact || c.number || "", group: false, how: "call", likely: false, msgTime: c.time || 0, callType: c.type || c.direction || "" };
      } catch (e) {}
      return m.callWith ? { conv: m.callWith, sender: m.callWith, how: "call", likely: true } : null;
    }
    // A Status is downloaded when the child views it - no chat message delivers it, so any match
    // would be a guess. The parent can still open "What was on screen" for that moment.
    if (info.src === "Status update" || info.dir === "self") return null;
    const dirOk = (n) => info.dir === "out" ? isOutgoing(n) : info.dir === "in" ? !isOutgoing(n) : true;
    const pkgOk = (x) => !info.pkg || !x || x === info.pkg || (info.pkg === "com.whatsapp" && x === "com.whatsapp.w4b");
    const hint = MEDIA_HINT[m.kind === "video" ? "video" : "audio"];
    try {
      const snap = await getDocs(query(sub(ctx.dev, "notifications"), where("time", ">=", t - 15 * 60000), where("time", "<=", t + 3 * 60000), orderBy("time", "desc"), limit(80)));
      const cand = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((n) => pkgOk(n.package) && dirOk(n) && (String(n.mime || "").startsWith(m.kind === "video" ? "video" : "audio") || hint.test(String(n.text || ""))))
        .sort((a, b) => Math.abs((a.time || 0) - t) - Math.abs((b.time || 0) - t));
      if (cand.length) {
        const n = cand[0], c = notifConv(n);
        const caption = String(n.text || "").replace(/^(🎥|📹|🎤|🎵|🎞️?)\s*(video|voice message|audio|gif)?\s*(\(\d+:\d+\))?\s*/i, "").trim();
        return { conv: c.conv, sender: isOutgoing(n) ? "You" : (n.sender || c.sender || c.conv), group: !!n.group, caption, msgTime: n.time || 0,
          how: "notification", likely: Math.abs((n.time || 0) - t) > 5 * 60000, dur: (String(n.text || "").match(/\((\d+:\d+)\)/) || [])[1] || "" };
      }
    } catch (e) {}
    // No notification (sent by the child, or a status): the chat open on screen at that time.
    try {
      const evs = await eventsRange(ctx.dev, t - 5 * 60000, t + 2 * 60000, 200);
      const near = evs.filter((e) => e.conv && pkgOk(e.pkg) && (info.dir !== "out" || !e.dir || e.dir === "out")).sort((a, b) => Math.abs((a.time || 0) - t) - Math.abs((b.time || 0) - t));
      if (near.length) return { conv: near[0].conv, sender: info.dir === "out" ? "You" : null, how: "screen", likely: true, msgTime: near[0].time || 0 };
    } catch (e) {}
    return null;
  })();
  ctx.cache.set(key, p);
  return p;
}

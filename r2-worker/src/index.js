// FamilySafety screenshot store on Cloudflare R2 (replaces Cloudinary for screenshots, v1.51).
//   PUT    /u?dev=<deviceId>&t=<ms>   body = image bytes   header X-Key  -> {key, url}
//   GET    /i/<key>                    public, unguessable key, cached forever
//   POST   /del  {keys:[...]}          header X-Key  -> {deleted}
//   POST   /deldev {dev}               header X-Key OR Firebase Bearer  -> {deleted}   (wipes prefix s/<dev>/)
//   POST   /purge {keys,img,vid}       Firebase Bearer  -> {r2,cldImg,cldVid}   (dashboard permanent delete)
// X-Key is the UPLOAD_KEY secret (wrangler secret put UPLOAD_KEY); the phones and the PC
// maintenance job hold it, the public dashboard never does.
const CORS = { "Access-Control-Allow-Origin": "*" };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...CORS } });
const MAX = 40 * 1024 * 1024;

function authed(req, env) {
  const k = req.headers.get("X-Key") || "";
  return env.UPLOAD_KEY && k.length === env.UPLOAD_KEY.length && k === env.UPLOAD_KEY;
}
// Verify the caller is a signed-in parent (Firebase ID token). We confirm the token with Google's
// Identity Toolkit for this project — no static secret is ever shipped to the public dashboard.
async function firebaseUser(req, env) {
  const h = req.headers.get("Authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!tok || !env.FB_API_KEY) return null;
  try {
    const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + env.FB_API_KEY,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: tok }) });
    if (!r.ok) return null;
    const j = await r.json();
    return j.users && j.users[0] ? j.users[0] : null;
  } catch (e) { return null; }
}
// Delete Cloudinary assets (image / video) with the admin key held only in Worker secrets.
async function cldDelete(env, ids, type) {
  if (!ids.length || !env.CLD_CLOUD || !env.CLD_KEY || !env.CLD_SECRET) return 0;
  const auth = "Basic " + btoa(env.CLD_KEY + ":" + env.CLD_SECRET);
  let gone = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const q = part.map((x) => "public_ids[]=" + encodeURIComponent(x)).join("&");
    try {
      const r = await fetch(`https://api.cloudinary.com/v1_1/${env.CLD_CLOUD}/resources/${type}/upload?${q}`, { method: "DELETE", headers: { Authorization: auth } });
      if (r.ok) gone += part.length;
    } catch (e) {}
  }
  return gone;
}
function rand(n) {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, n * 2);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...CORS, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Key", "Access-Control-Max-Age": "86400" } });

    if (req.method === "GET" && p.startsWith("/i/")) {
      const key = decodeURIComponent(p.slice(3));
      const obj = await env.SHOTS.get(key);
      if (!obj) return new Response("not found", { status: 404, headers: CORS });
      return new Response(obj.body, { headers: { ...CORS, "Content-Type": obj.httpMetadata?.contentType || "image/webp",
        "Cache-Control": "public, max-age=31536000, immutable", "ETag": obj.httpEtag } });
    }

    if (req.method === "PUT" && p === "/u") {
      if (!authed(req, env)) return json({ error: "unauthorized" }, 401);
      const dev = (url.searchParams.get("dev") || "unknown").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "unknown";
      const t = Number(url.searchParams.get("t")) || Date.now();
      const len = Number(req.headers.get("Content-Length") || 0);
      if (len > MAX) return json({ error: "too large" }, 413);
      const body = await req.arrayBuffer();
      if (!body.byteLength || body.byteLength > MAX) return json({ error: "bad size" }, 400);
      const day = new Date(t).toISOString().slice(0, 10);
      const type = req.headers.get("Content-Type") || "image/webp";
      const ext = type.includes("jpeg") ? "jpg" : type.includes("png") ? "png"
        : type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg"
        : type.includes("3gpp") ? "3gp" : type.includes("webm") ? "webm"
        : type.includes("amr") ? "amr" : type.includes("matroska") ? "mkv"
        : type.startsWith("video/") ? "mp4" : type.startsWith("audio/") ? "m4a" : "webp";
      const prefix = type.startsWith("video/") || type.startsWith("audio/") ? "m" : "s";
      const key = `${prefix}/${dev}/${day}/${t}_${rand(8)}.${ext}`;
      await env.SHOTS.put(key, body, { httpMetadata: { contentType: type } });
      return json({ key, url: `${url.origin}/i/${key}` });
    }

    if (req.method === "POST" && p === "/del") {
      if (!authed(req, env)) return json({ error: "unauthorized" }, 401);
      let keys = [];
      try { keys = ((await req.json()).keys || []).filter((k) => typeof k === "string" && (k.startsWith("s/") || k.startsWith("m/"))); } catch (e) {}
      for (let i = 0; i < keys.length; i += 1000) await env.SHOTS.delete(keys.slice(i, i + 1000));
      return json({ deleted: keys.length });
    }

    // Permanent delete from the dashboard: wipe R2 screenshot keys + Cloudinary image/video assets
    // in one call, authenticated by the signed-in parent's Firebase token (no secret in the browser).
    if (req.method === "POST" && p === "/purge") {
      if (!(await firebaseUser(req, env))) return json({ error: "unauthorized" }, 401);
      let body = {};
      try { body = await req.json(); } catch (e) {}
      const keys = (body.keys || []).filter((k) => typeof k === "string" && (k.startsWith("s/") || k.startsWith("m/")));
      const img = (body.img || []).filter((x) => typeof x === "string" && x);
      const vid = (body.vid || []).filter((x) => typeof x === "string" && x);
      let r2 = 0;
      for (let i = 0; i < keys.length; i += 1000) { await env.SHOTS.delete(keys.slice(i, i + 1000)); r2 += Math.min(1000, keys.length - i); }
      const cldImg = await cldDelete(env, img, "image");
      const cldVid = await cldDelete(env, vid, "video");
      return json({ r2, cldImg, cldVid });
    }

    // Delete EVERY file of one device (prefixes s/<dev>/ and m/<dev>/) in one call — for the device wipe.
    if (req.method === "POST" && p === "/deldev") {
      if (!authed(req, env) && !(await firebaseUser(req, env))) return json({ error: "unauthorized" }, 401);
      let dev = "";
      try { dev = String((await req.json()).dev || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64); } catch (e) {}
      if (!dev) return json({ error: "no dev" }, 400);
      let deleted = 0;
      for (const pfx of [`s/${dev}/`, `m/${dev}/`]) {
        let cursor;
        do {
          const list = await env.SHOTS.list({ prefix: pfx, cursor, limit: 1000 });
          if (list.objects.length) { await env.SHOTS.delete(list.objects.map((o) => o.key)); deleted += list.objects.length; }
          cursor = list.truncated ? list.cursor : null;
        } while (cursor);
      }
      return json({ deleted });
    }

    return new Response("FamilySafety image store", { status: p === "/" ? 200 : 404, headers: CORS });
  },
};

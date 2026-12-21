// Shared Google Gemini helper (free tier, runs in the parent's browser with their own key).
// The key is stored only in localStorage on this device; nothing is sent anywhere except directly
// to Google when the parent explicitly uses an AI feature.
import { confirmBox, promptBox, toast } from "./util.js";

const MODEL = "gemini-2.0-flash";
const KEY_LS = "fsl_gemini_key";

export function hasKey() { return !!(localStorage.getItem(KEY_LS) || "").trim(); }
export function forgetKey() { localStorage.removeItem(KEY_LS); }

/** Get the stored key, or walk the parent through adding one (with a clear consent message). */
export async function ensureKey(consentMessage) {
  let key = (localStorage.getItem(KEY_LS) || "").trim();
  if (key) return key;
  if (!(await confirmBox({ title: "Turn on this AI feature?", danger: false, okText: "Continue", message: consentMessage }))) return null;
  const k = await promptBox({ title: "Paste your Google AI (Gemini) key", hint: "Free from aistudio.google.com → “Get API key”. Stored only in this browser.", okText: "Save" });
  if (!k) return null;
  key = k.trim(); localStorage.setItem(KEY_LS, key);
  return key;
}

function endpoint(key, model = MODEL) { return "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key); }
// Newest free models first; a retired model name answers 404, so fall through to the next.
const MODELS = ["gemini-2.5-flash", "gemini-flash-latest", MODEL];
async function post(key, body) {
  let res = null;
  for (const m of MODELS) {
    res = await fetch(endpoint(key, m), { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (res.status !== 404) break;
  }
  return res;
}

function readText(j) {
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return parts.map((p) => p.text || "").join("").trim();
}

/** Text-only generation. */
export async function geminiText(key, prompt) {
  const res = await post(key, JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }));
  if (!res.ok) throw new Error("Gemini " + res.status + ": " + (await res.text()).replace(/\s+/g, " ").slice(0, 160));
  return readText(await res.json());
}

// Image-generating models (free tier). A retired/unavailable name answers 404/400 → fall through.
const IMAGE_MODELS = ["gemini-2.5-flash-image", "gemini-2.0-flash-preview-image-generation"];
/** Generate ONE image from a text prompt. Returns a data: URL, or throws. */
export async function geminiImage(key, prompt) {
  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
  });
  let lastErr = "image generation unavailable";
  for (const m of IMAGE_MODELS) {
    const res = await fetch(endpoint(key, m), { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (!res.ok) { lastErr = "Gemini " + res.status + ": " + (await res.text()).replace(/\s+/g, " ").slice(0, 160); continue; }
    const j = await res.json();
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    for (const p of parts) {
      const d = p.inlineData || p.inline_data;
      if (d && d.data) return "data:" + (d.mimeType || d.mime_type || "image/png") + ";base64," + d.data;
    }
    // Model answered but gave no image (often a safety refusal) — note any text it returned.
    const t = parts.map((p) => p.text || "").join(" ").trim();
    lastErr = t ? "No image (model said: " + t.slice(0, 120) + ")" : "No image returned for this scene.";
  }
  throw new Error(lastErr);
}

/** Vision generation: prompt + a few images ([{mime, b64}]). */
export async function geminiVision(key, prompt, images) {
  const parts = [{ text: prompt }];
  for (const im of images) parts.push({ inline_data: { mime_type: im.mime || "image/jpeg", data: im.b64 } });
  const res = await post(key, JSON.stringify({ contents: [{ parts }] }));
  if (!res.ok) throw new Error("Gemini " + res.status + ": " + (await res.text()).replace(/\s+/g, " ").slice(0, 160));
  return readText(await res.json());
}

/** Fetch an image URL and return its base64 body (no data: prefix). Cloudinary serves CORS-open images. */
export async function urlToB64(url) {
  const blob = await (await fetch(url, { mode: "cors" })).blob();
  const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  const s = String(dataUrl); const i = s.indexOf(","); return { mime: (s.slice(5, s.indexOf(";")) || "image/jpeg"), b64: s.slice(i + 1) };
}

/** Blob -> {mime, b64} for inline Gemini input (audio / video / image). */
export async function blobToB64(blob) {
  const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  const s = String(dataUrl); return { mime: blob.type || s.slice(5, s.indexOf(";")) || "application/octet-stream", b64: s.slice(s.indexOf(",") + 1) };
}

export { toast };

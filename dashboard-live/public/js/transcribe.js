// On-device speech-to-text for voice notes / videos (no data leaves the browser).
// Uses Whisper through transformers.js (ONNX, runs in the browser). The model (~40 MB for "tiny",
// ~75 MB for "base") downloads once and is cached by the browser; later runs start instantly.
let pipeP = {};

async function getPipe(size, onStatus) {
  if (!pipeP[size]) {
    pipeP[size] = (async () => {
      onStatus("Loading the speech model (first time only, ~" + (size === "base" ? "75" : "40") + " MB)…");
      const T = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3");
      T.env.allowLocalModels = false;
      return T.pipeline("automatic-speech-recognition", "onnx-community/whisper-" + size, {
        dtype: "q8",
        progress_callback: (p) => { if (p.status === "progress" && p.total) onStatus("Downloading speech model… " + Math.round((p.loaded / p.total) * 100) + "%"); },
      });
    })().catch((e) => { pipeP[size] = null; throw e; });
  }
  return pipeP[size];
}

/** Decode any audio/video file the browser can play into 16 kHz mono samples. */
async function decode(blob) {
  const buf = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ac = new Ctx({ sampleRate: 16000 });
  try {
    const ab = await ac.decodeAudioData(buf);
    if (ab.numberOfChannels === 1) return ab.getChannelData(0);
    const a = ab.getChannelData(0), b = ab.getChannelData(1), out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) / 2;
    return out;
  } finally { ac.close().catch(() => {}); }
}

/** -> {text, chunks:[{text, timestamp:[s,e]}], seconds}. task: "transcribe" | "translate" (to English). */
export async function transcribe(blob, { task = "transcribe", size = "tiny", onStatus = () => {} } = {}) {
  onStatus("Reading the audio…");
  let audio;
  try { audio = await decode(blob); } catch (e) { throw new Error("This browser can't read the audio in this file (" + (blob.type || "unknown type") + ")."); }
  const pipe = await getPipe(size, onStatus);
  onStatus("Listening… (" + Math.round(audio.length / 16000) + " s of audio)");
  const out = await pipe(audio, { task, chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
  return { text: String(out.text || "").trim(), chunks: out.chunks || [], seconds: audio.length / 16000 };
}

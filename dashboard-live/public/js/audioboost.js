// Make faint recordings louder (for earpiece calls where the far side barely leaks into the mic).
// Decodes the clip, mixes to mono, normalises the volume up to the loudest safe level with a gentle
// soft-knee limiter so it doesn't clip, and returns a 16 kHz WAV — louder to listen to AND easier
// for the AI to transcribe. Everything runs in the browser; nothing is uploaded.

async function decodeMono(blob, targetRate) {
  const buf = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ac = new Ctx();
  try {
    const ab = await ac.decodeAudioData(buf.slice(0));
    const chs = ab.numberOfChannels, n = ab.length;
    const mono = new Float32Array(n);
    for (let c = 0; c < chs; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / chs; }
    if (!targetRate || ab.sampleRate === targetRate) return { data: mono, rate: ab.sampleRate };
    // Resample with an OfflineAudioContext.
    const off = new OfflineAudioContext(1, Math.ceil(n * targetRate / ab.sampleRate), targetRate);
    const src = off.createBufferSource(); const b = off.createBuffer(1, n, ab.sampleRate); b.copyToChannel(mono, 0);
    src.buffer = b; src.connect(off.destination); src.start();
    const out = await off.startRendering();
    return { data: out.getChannelData(0), rate: targetRate };
  } finally { ac.close().catch(() => {}); }
}

/** boost: "auto" normalises to the peak; a number multiplies by that gain. */
function amplify(data, boost) {
  let peak = 1e-6; for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > peak) peak = a; }
  const gain = boost === "auto" ? Math.min(12, 0.97 / peak) : boost;
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) { const x = data[i] * gain; out[i] = x <= -1 || x >= 1 ? Math.tanh(x) : x; }   // soft-limit
  return { out, gain };
}

function toWav(data, rate) {
  const n = data.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44; for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, data[i])); v.setInt16(o, s * 32767, true); o += 2; }
  return new Blob([buf], { type: "audio/wav" });
}

/** Louder WAV for playback (keeps the clip's own sample rate). Returns {blob, gain, seconds}. */
export async function boostForPlayback(blob, boost = "auto") {
  const { data, rate } = await decodeMono(blob, 0);
  const { out, gain } = amplify(data, boost);
  return { blob: toWav(out, rate), gain, seconds: data.length / rate };
}

/** Louder 16 kHz WAV sized for the AI (<= ~maxMB). Falls back to the original blob when it would be
 *  too big (very long call) so transcription still works, just without the boost. */
export async function boostForAI(blob, maxMB = 15) {
  try {
    const { data, rate } = await decodeMono(blob, 16000);
    const { out } = amplify(data, "auto");
    const wav = toWav(out, rate);
    if (wav.size <= maxMB * 1048576) return { blob: wav, boosted: true };
  } catch (e) {}
  return { blob, boosted: false };
}

// Global background audio player + a "now playing" indicator in the header.
// One persistent <audio> element lives on <body> (outside #view) so audio keeps playing while the
// parent moves between pages. The header pill shows the current clip; tapping it jumps back to the
// Audio & video page and reveals what is playing. Audio only — video stays inline on its own page.
import { icon } from "./icons.js";

let audio = null, pill = null, cur = null, onOpen = null, reveal = false;
const listeners = new Set();

const playing = () => !!(audio && cur && !audio.paused && !audio.ended);
const emit = () => listeners.forEach((f) => { try { f(cur, playing()); } catch (e) {} });

/** Subscribe to play/pause/track changes (returns an unsubscribe fn). */
export function onPlayerChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
export function currentTrack() { return cur; }
export function isPlaying() { return playing(); }
/** The header "show what's playing" tap sets a one-shot flag the Audio & video page reads on mount
 *  to scroll the playing clip into view. */
export function consumeReveal() { const r = reveal; reveal = false; return r; }

export function initPlayer({ open } = {}) {
  if (pill) return;
  onOpen = open;
  audio = new Audio();
  audio.preload = "metadata";
  const top = document.querySelector(".top");
  if (!top) return;
  pill = document.createElement("div");
  pill.id = "nowplaying"; pill.className = "np hidden";
  pill.innerHTML =
    '<button class="np-open" title="Show what’s playing"><span class="np-eq"><i></i><i></i><i></i></span>' +
    '<span class="np-title"></span></button>' +
    '<button class="np-btn np-toggle" title="Pause">' + icon("pause", 16) + "</button>" +
    '<button class="np-btn np-close" title="Stop">' + icon("x", 16) + "</button>";
  top.insertBefore(pill, top.firstChild);
  pill.querySelector(".np-open").onclick = () => { if (cur && onOpen) { reveal = true; onOpen(cur); } };
  pill.querySelector(".np-toggle").onclick = () => { if (!cur) return; if (audio.paused) audio.play().catch(() => {}); else audio.pause(); };
  pill.querySelector(".np-close").onclick = () => stopPlayer();
  audio.addEventListener("play", paint);
  audio.addEventListener("pause", paint);
  audio.addEventListener("ended", () => stopPlayer());   // clip finished -> clear the pill (dismisses it on phones, which have no close button)
  audio.addEventListener("error", () => {   // a Cloudinary low-quality transform can be refused -> original
    if (cur && cur._fallback) { const f = cur._fallback; cur._fallback = null; audio.src = f; audio.play().catch(() => {}); }
  });
}

function paint() {
  if (!pill) return;
  if (!cur) { pill.classList.add("hidden"); emit(); return; }
  pill.classList.remove("hidden");
  pill.classList.toggle("np-playing", playing());
  pill.querySelector(".np-title").textContent = cur.title || "Audio";
  const tg = pill.querySelector(".np-toggle");
  tg.innerHTML = icon(audio.paused ? "play" : "pause", 16);
  tg.title = audio.paused ? "Play" : "Pause";
  emit();
}

/** Start (or replace) background audio. track = {dev, id, title}; src is a URL or blob: URL;
 *  fallback is tried once if src errors. */
export function playAudio(track, src, fallback) {
  if (!audio) return;
  if (cur && cur._blob) { try { URL.revokeObjectURL(cur._blob); } catch (e) {} }
  cur = { ...track, _fallback: fallback || null, _blob: (src && src.startsWith("blob:")) ? src : null };
  audio.src = src;
  audio.play().catch(() => {});
  paint();
}

export function stopPlayer() {
  if (!audio) return;
  audio.pause();
  if (cur && cur._blob) { try { URL.revokeObjectURL(cur._blob); } catch (e) {} }
  try { audio.removeAttribute("src"); audio.load(); } catch (e) {}
  cur = null;
  paint();
}

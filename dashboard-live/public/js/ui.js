// Premium UI pieces, kept tiny: a custom dropdown (~1 KB, no library) and a themed date/time
// picker (flatpickr, ~14 KB gzipped, loaded only the first time a calendar is opened).
import { icon } from "./icons.js";

const isPhone = () => window.innerWidth <= 860;

// ---------------- custom dropdown ----------------
/** Upgrade a native <select> into a styled dropdown. The <select> stays the source of truth, so
 *  existing code (sel.value, "change" listeners) keeps working unchanged. */
export function enhanceSelect(sel) {
  if (!sel || sel._fs) return;
  sel._fs = true;
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "fs-sel"; btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false");
  sel.classList.add("hidden");
  sel.after(btn);
  const refresh = () => { const o = sel.selectedOptions[0]; btn.innerHTML = "<span>" + (o ? o.textContent : "") + "</span>" + icon("chevron", 16); };
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(sel, "value", { configurable: true, get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); refresh(); } });
  new MutationObserver(refresh).observe(sel, { childList: true, subtree: true, attributes: true });
  sel.addEventListener("change", refresh);
  btn.onclick = () => openMenu(sel, btn);
  refresh();
}

function openMenu(sel, btn) {
  closeMenus();
  const phone = isPhone();
  const menu = document.createElement("div");
  menu.className = "fs-menu" + (phone ? " sheet-mode" : ""); menu.setAttribute("role", "listbox");
  menu.innerHTML = [...sel.options].map((o, i) => '<div class="fs-opt' + (o.selected ? " on" : "") + '" role="option" data-i="' + i + '">' +
    "<span>" + o.textContent + "</span>" + (o.selected ? icon("check", 16) : "") + "</div>").join("");
  const back = document.createElement("div"); back.className = "fs-backdrop"; if (!phone) back.style.background = "transparent";
  document.body.append(back, menu);
  if (!phone) {
    const r = btn.getBoundingClientRect(), mh = Math.min(menu.scrollHeight, innerHeight * 0.6);
    menu.style.minWidth = Math.max(180, r.width) + "px";
    menu.style.left = Math.min(r.left, innerWidth - menu.offsetWidth - 8) + "px";
    menu.style.top = (r.bottom + 6 + mh > innerHeight ? Math.max(8, r.top - mh - 6) : r.bottom + 6) + "px";
  }
  btn.setAttribute("aria-expanded", "true");
  let act = [...sel.options].findIndex((o) => o.selected);
  const opts = () => [...menu.querySelectorAll(".fs-opt")];
  const mark = () => opts().forEach((o, i) => o.classList.toggle("act", i === act));
  const choose = (i) => {
    if (i >= 0 && sel.selectedIndex !== i) { sel.selectedIndex = i; sel.dispatchEvent(new Event("change", { bubbles: true })); }
    close();
  };
  const key = (e) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") { act = Math.min(opts().length - 1, act + 1); mark(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { act = Math.max(0, act - 1); mark(); e.preventDefault(); }
    else if (e.key === "Enter") { choose(act); e.preventDefault(); }
  };
  function close() { menu.remove(); back.remove(); btn.setAttribute("aria-expanded", "false"); document.removeEventListener("keydown", key); }
  menu._close = close;
  menu.onclick = (e) => { const o = e.target.closest(".fs-opt"); if (o) choose(+o.dataset.i); };
  back.onclick = close;
  document.addEventListener("keydown", key);
  const on = menu.querySelector(".on"); if (on) on.scrollIntoView({ block: "nearest" });
}
export function closeMenus() { document.querySelectorAll(".fs-menu").forEach((m) => m._close ? m._close() : m.remove()); }
/** Upgrade every plain <select> inside an element. */
export const enhanceAll = (root) => root.querySelectorAll("select").forEach(enhanceSelect);

// ---------------- date / time picker (flatpickr) ----------------
let fpP = null;
function loadFlatpickr() {
  if (window.flatpickr) return Promise.resolve();
  if (!fpP) fpP = new Promise((res, rej) => {
    const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "https://cdn.jsdelivr.net/npm/flatpickr@4.6.13/dist/flatpickr.min.css";
    document.head.prepend(css);   // ours (styles.css) loads after, so the theme overrides win
    const s = document.createElement("script"); s.src = "https://cdn.jsdelivr.net/npm/flatpickr@4.6.13/dist/flatpickr.min.js";
    s.onload = res; s.onerror = () => { fpP = null; rej(new Error("Calendar failed to load")); };
    document.head.appendChild(s);
  });
  return fpP;
}

/** Open a calendar: a bottom sheet on phones, a centred card on larger screens (no fiddly
 *  popover positioning). Resolves to the picked Date, or null if dismissed. */
export async function pickDate(anchor, { value = null, maxDate = null, minDate = null, enableTime = false, title = null } = {}) {
  if (anchor) anchor.classList.add("busy");
  try { await loadFlatpickr(); } finally { if (anchor) anchor.classList.remove("busy"); }
  closeMenus();
  return new Promise((resolve) => {
    const back = document.createElement("div"); back.className = "fs-backdrop";
    const box = document.createElement("div");
    box.className = "dp" + (isPhone() ? " sheet-mode" : "");
    box.innerHTML = '<div class="dp-h"><b>' + (title || (enableTime ? "Pick date & time" : "Pick a date")) + '</b>' +
      '<button type="button" class="icon-btn dp-x" aria-label="Close">' + icon("x", 18) + "</button></div>" +
      '<input class="hidden"><div class="dp-cal"></div><div class="dp-f">' +
      '<button type="button" class="ghost small dp-today">Today</button><span class="grow"></span>' +
      (enableTime ? '<button type="button" class="primary dp-ok">Done</button>' : "") + "</div>";
    document.body.append(back, box);
    let done = false;
    const fp = window.flatpickr(box.querySelector("input"), {
      inline: true, appendTo: box.querySelector(".dp-cal"), disableMobile: true, enableTime, time_24hr: false,
      minuteIncrement: 5, defaultDate: value || (enableTime ? new Date() : undefined),
      maxDate: maxDate || undefined, minDate: minDate || undefined, monthSelectorType: "static",
      onChange: (d) => { if (!enableTime && d[0]) finish(d[0]); },
    });
    function finish(v) {
      if (done) return; done = true;
      document.removeEventListener("keydown", key);
      box.classList.add("out"); back.classList.add("out");
      setTimeout(() => { fp.destroy(); box.remove(); back.remove(); }, 160);
      resolve(v);
    }
    const key = (e) => { if (e.key === "Escape") finish(null); };
    document.addEventListener("keydown", key);
    back.onclick = () => finish(null);
    box.querySelector(".dp-x").onclick = () => finish(null);
    box.querySelector(".dp-today").onclick = () => {
      const t = new Date();
      if (enableTime) fp.setDate(t, false); else finish(new Date(t.getFullYear(), t.getMonth(), t.getDate()));
    };
    const ok = box.querySelector(".dp-ok"); if (ok) ok.onclick = () => finish(fp.selectedDates[0] || null);
  });
}

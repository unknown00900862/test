// App shell: sign-in, device switcher, theme, navigation (sidebar on desktop, tab bar on phones)
// and a router that lazy-loads each section on demand.
import { auth, db, onAuthStateChanged, signInWithEmailAndPassword, signOut, collection, getDocs, doc, onSnapshot } from "./fb.js";
import { $, $$, esc, loading, errorBox, sheet } from "./util.js";
import { icon } from "./icons.js";
import { enhanceSelect, closeMenus } from "./ui.js";

const NAV = [
  ["overview", "home", "Overview"], ["summary", "clock", "Summary"], ["screens", "image", "Screenshots"], ["chats", "chat", "Chats"], ["events", "link", "Links & text"], ["calls", "phone", "Calls"],
  ["contacts", "users", "Contacts"], ["media", "headphones", "Audio & video"], ["activity", "apps", "App usage"], ["location", "pin", "Location"],
  ["important", "star", "Important"], ["deleted", "shield", "Deleted on phone"], ["security", "lock", "Security"], ["backups", "copy", "Backup check"], ["profiles", "camera", "Profile check"], ["report", "report", "Export report"], ["bin", "trash", "Recycle bin"], ["settings", "settings", "Settings"],
];
const TABS = ["overview", "screens", "chats", "calls"];   // + "More" on phones
const ROUTES = NAV.map((n) => n[0]);
const state = { devices: [], dev: null, device: {}, cache: new Map(), current: null, token: 0, unsubDevice: null, route: "overview" };

const devName = (id) => (state.devices.find((d) => d.id === id) || {}).name || "Device";
function ctx() {
  return { dev: state.dev, devName: devName(state.dev), device: state.device, cache: state.cache, go: (r) => { location.hash = "#/" + r; } };
}

// ---------- chrome: icons, nav, theme ----------
$("#signout").innerHTML = icon("logout", 18);
$("#nav").innerHTML = NAV.map(([r, ic, l]) => '<a href="#/' + r + '" data-r="' + r + '">' + icon(ic, 19) + "<span>" + esc(l) + "</span></a>").join("") +
  '<a class="nav-old" href="https://family-safety-82898.web.app" target="_blank" rel="noopener">' + icon("external", 16) + "<span>Old dashboard</span></a>";
$("#tabbar").innerHTML = TABS.map((r) => { const [, ic, l] = NAV.find((n) => n[0] === r); return '<a href="#/' + r + '" data-r="' + r + '">' + icon(ic, 22) + "<span>" + esc(l) + "</span></a>"; }).join("") +
  '<a href="#" data-more="1">' + icon("grid", 22) + "<span>More</span></a>";
$("#tabbar").addEventListener("click", (e) => {
  if (!e.target.closest("[data-more]")) return;
  e.preventDefault();
  if (document.querySelector(".navsheet")) return;   // already open
  const sh = sheet("More", '<div class="navsheet">' + NAV.filter((n) => !TABS.includes(n[0])).map(([r, ic, l]) =>
    '<a href="#/' + r + '" class="' + (state.route === r ? "on" : "") + '">' + icon(ic, 24) + "<span>" + esc(l) + "</span></a>").join("") +
    '<a href="https://family-safety-82898.web.app" target="_blank" rel="noopener">' + icon("external", 24) + "<span>Old dashboard</span></a></div>");
  sh.el.addEventListener("click", (ev) => { if (ev.target.closest("a")) sh.close(); });
});

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("fs_theme", t);
  document.querySelector('meta[name="theme-color"]').content = t === "light" ? "#ffffff" : "#0b0f14";
  $("#themeBtn").innerHTML = icon(t === "dark" ? "sun" : "moon", 19);
  $("#themeBtn").title = t === "dark" ? "Switch to light mode" : "Switch to dark mode";
}
applyTheme(document.documentElement.dataset.theme || "dark");
$("#themeBtn").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");

// Upgrade every <select> the moment it appears anywhere (sections render them dynamically).
new MutationObserver(() => document.querySelectorAll("select:not(.hidden)").forEach((s) => { if (!s._fs) enhanceSelect(s); }))
  .observe(document.body, { childList: true, subtree: true });

// Installable app: offline shell + fast start (see sw.js).
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));

// ---------- auth ----------
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#loginErr").textContent = "";
  $("#signin").disabled = true;
  try { await signInWithEmailAndPassword(auth, $("#email").value.trim(), $("#password").value); }
  catch (err) { $("#loginErr").textContent = String(err.code || err.message).replace("auth/", "").replace(/-/g, " "); }
  finally { $("#signin").disabled = false; }
});
$("#signout").onclick = () => signOut(auth);

onAuthStateChanged(auth, async (user) => {
  $("#boot").classList.add("hidden");
  if (!user) {
    $("#shell").classList.add("hidden");
    $("#login").classList.remove("hidden");
    if (state.unsubDevice) { state.unsubDevice(); state.unsubDevice = null; }
    return;
  }
  $("#login").classList.add("hidden");
  $("#shell").classList.remove("hidden");
  await loadDevices();
});

// ---------- devices ----------
async function loadDevices() {
  $("#view").innerHTML = loading("Loading devices…");
  try {
    const snap = await getDocs(collection(db, "devices"));
    state.devices = snap.docs.map((d) => ({ id: d.id, name: d.data().displayName || d.data().name || d.id.slice(0, 6) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) { $("#view").innerHTML = errorBox(e); return; }
  if (!state.devices.length) { $("#view").innerHTML = '<div class="empty"><div class="empty-ic">📱</div>No devices yet.</div>'; return; }
  const sel = $("#device");
  sel.innerHTML = state.devices.map((d) => '<option value="' + esc(d.id) + '">' + esc(d.name) + "</option>").join("");
  const saved = localStorage.getItem("fs_dev");
  const pick = state.devices.some((d) => d.id === saved) ? saved : state.devices[0].id;
  sel.value = pick;
  sel.onchange = () => setDevice(sel.value);
  setDevice(pick);
}

function setDevice(id) {
  state.dev = id;
  state.device = {};
  state.cache = new Map();
  localStorage.setItem("fs_dev", id);
  if (state.unsubDevice) state.unsubDevice();
  // One live listener on the small device doc (status, location, health) - 1 read per change.
  state.unsubDevice = onSnapshot(doc(db, "devices", id), (d) => {
    if (state.dev !== id) return;
    state.device = d.data() || {};
    paintDot();
    if (state.current && state.current.onDevice) state.current.onDevice(state.device);
  }, () => {});
  route();
}

function paintDot() {
  const ls = state.device.lastSeen || 0, age = Date.now() - ls, dot = $("#devDot");
  dot.className = "dot" + (ls && age < 5 * 60000 ? " on" : ls && age < 60 * 60000 ? " stale" : "");
  dot.title = ls ? "Last seen " + new Date(ls).toLocaleString() : "Never seen";
}
setInterval(paintDot, 30000);

// ---------- router ----------
async function route() {
  if (!state.dev) return;
  let r = (location.hash.match(/^#\/(\w+)/) || [])[1] || "overview";
  if (!ROUTES.includes(r)) r = "overview";
  state.route = r;
  closeMenus();
  $$("#nav a[data-r], #tabbar a[data-r]").forEach((a) => a.classList.toggle("on", a.dataset.r === r));
  const more = $("#tabbar [data-more]"); if (more) more.classList.toggle("on", !TABS.includes(r));
  if (state.current && state.current.unmount) { try { state.current.unmount(); } catch (e) {} }
  state.current = null;
  const token = ++state.token;
  const view = $("#view");
  view.innerHTML = loading();
  window.scrollTo(0, 0); view.scrollTop = 0;
  try {
    const mod = await import("./sections/" + r + ".js");
    if (token !== state.token) return;          // user navigated again meanwhile
    state.current = mod;
    await mod.mount(view, ctx());
  } catch (e) {
    if (token === state.token) view.innerHTML = errorBox(e);
  }
}
window.addEventListener("hashchange", route);

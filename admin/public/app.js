const $ = (id) => document.getElementById(id);
const inr = (paise) => "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (s) => new Date(s * 1000).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

// Build DOM with textContent only: order data is customer-supplied and never parsed as HTML.
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === "class") n.className = v; else if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v); }
  for (const k of kids.flat()) n.append(k instanceof Node ? k : document.createTextNode(k ?? ""));
  return n;
}
async function api(path, body) {
  const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "ntagz-admin" }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  if (r.status === 401) { location.reload(); throw new Error("signed out"); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Request failed");
  return data;
}
$("out").onclick = async () => { await api("/api/auth/logout", {}); location.reload(); };
api("/api/me").then((m) => { $("who").textContent = m.email; }).catch(() => {});

// ── shell: sidebar menu (drawer on small screens), page title, skip link ──
const NAV_MQ = window.matchMedia("(min-width: 1200px)");
function setMenu(open) {
  document.body.classList.toggle("nav-open", open);
  $("menu").setAttribute("aria-expanded", String(open));
  $("scrim").hidden = !open;
  for (const n of [$("content"), $("tabbar"), document.querySelector(".topbar")]) n.inert = open; // keyboard and screen readers stay inside the open menu
  if (open) setTimeout(() => ($("sidebar").querySelector("a[aria-current=page]") || $("nav-home")).focus(), 30); // after the drawer is visible
}
$("menu").onclick = () => setMenu(true);
$("menuclose").onclick = () => { setMenu(false); $("menu").focus(); };
$("scrim").onclick = () => setMenu(false);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.body.classList.contains("nav-open") && !document.querySelector("dialog[open]")) { setMenu(false); $("menu").focus(); } });
NAV_MQ.addEventListener("change", () => setMenu(false));
document.querySelectorAll(".sb-nav a").forEach((a) => a.addEventListener("click", () => setMenu(false)));
document.querySelector(".skip").addEventListener("click", (e) => { e.preventDefault(); $("content").focus(); }); // a "#content" hash would change the section
function syncTitle() {
  const h = location.hash.split("?")[0] || "#/home";
  const a = [...document.querySelectorAll(".sb-nav a")].find((x) => h.startsWith(x.getAttribute("href"))) || $("nav-home");
  const name = a.textContent.trim(), key = a.id.slice(4);
  document.querySelectorAll("#tabbar a").forEach((t) => t.setAttribute("aria-current", t.dataset.tab === key ? "page" : "false"));
  document.title = "NTAGZ Admin — " + name; $("curview").textContent = name;
}
window.addEventListener("hashchange", () => { if (document.body.classList.contains("nav-open")) setMenu(false); syncTitle(); }); syncTitle(); // Back closes an open menu too

// One look for every "could not load" state: a short message and a Retry button. Shown in the table too, since the card list is hidden on wide screens.
function loadError(text, retry, title) {
  return el("div", { class: "state-err", role: "alert" }, title ? el("h1", { class: "pv-title" }, title) : "", el("p", {}, text), retry ? el("button", { class: "btn small", type: "button", onclick: retry }, "Retry") : "");
}

// Orders: rarely used filters sit behind "More filters", which shows how many of them are set and opens by itself when any is.
(function () {
  const btn = $("ofmore"), box = $("ofx"); if (!btn || !box) return;
  const ids = ["market", "country", "quote_status", "from", "to"];
  const sync = (force) => {
    const n = ids.filter((id) => $(id).value).length;
    if (force !== undefined) box.hidden = !force; else if (n) box.hidden = false;
    btn.setAttribute("aria-expanded", String(!box.hidden));
    btn.textContent = (box.hidden ? "More filters" : "Fewer filters") + (n ? ` (${n})` : "");
  };
  btn.onclick = () => sync(box.hidden);
  $("filters").addEventListener("input", () => sync()); $("filters").addEventListener("change", () => sync());
  $("oclear").addEventListener("click", () => setTimeout(() => sync(false), 0));
  window.addEventListener("DOMContentLoaded", () => setTimeout(() => sync(), 0));
})();

// Home: what needs doing now, money in over the last 14 days, latest orders. Shares $, el, api, inr, when with app.js and the order helpers with orders.js.
const svgEl = (tag, attrs = {}, ...kids) => { const n = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids); return n; };
const rs = (paise) => "₹" + Math.round(paise / 100).toLocaleString("en-IN");
const nOrders = (n) => `${n} order${n === 1 ? "" : "s"}`;

function stepLink(n, title, sub, href) {
  return el("a", { class: "h-step " + (n ? "go" : "zero"), href }, el("span", { class: "h-count" }, String(n)), el("span", {}, el("b", {}, title), el("span", { class: "sub" }, sub)), el("span", { "aria-hidden": "true" }, "→"));
}

function todoSection({ counts: c, stock }) {
  // Paid and offline orders start as "confirmed"; only some (mostly international) start as "placed" and need accepting first.
  const flow = [[c.to_pack, "To pack", "New and confirmed orders to make or pack", "to_pack"], [c.to_ship, "To ship", "Packed, needs a courier and AWB", "to_ship"], [c.in_transit, "On the way", "With the courier, mark delivered when they arrive", "in_transit"]]
    .map(([n, t, s, v]) => stepLink(n, t, s, "#/orders?view=" + v));
  const extra = [ // shown only when there is something in them
    [c.to_confirm, "To confirm", "Waiting for you to accept them", "#/orders?view=to_confirm"],
    [c.attention, "Problems", "On hold, or the courier could not deliver", "#/orders?view=attention"],
    [c.payment_pending, "Not paid yet", c.owed_paise ? `${rs(c.owed_paise)} still to collect` : "Payment has not been recorded", "#/orders?view=payment_pending"],
    [c.quotes_needed, "Shipping quotes to send", "International orders waiting for a price", "#/orders?market=INTL&quote_status=required"],
    [c.preorder_wait, "Pre-orders waiting for stock", "Dispatch these when stock arrives", "#/orders?view=preorder_wait"],
    [stock.out, "Tracked stock run out", "Of the products where you track stock", "#/products"], [stock.low, "Tracked stock running low", "At or below the low-stock alert you set", "#/products"],
  ].filter(([n]) => n > 0).map((x) => stepLink(...x));
  return el("section", { class: "h-sec" }, el("h2", {}, "What needs doing"), el("div", { class: "h-flow" }, flow, extra),
    c.to_pack + c.to_ship + c.in_transit + extra.length === 0 ? el("p", { class: "h-clear" }, "All caught up. New orders will appear here.") : "");
}

function moneySection(days) {
  const total = days.reduce((s, d) => s + d.paise, 0), today = days[days.length - 1], max = Math.max(...days.map((d) => d.paise), 1);
  const say = (d) => `${d === today ? "Today" : dayText(d.day)}: ${rs(d.paise)} from ${nOrders(d.orders)}`;
  const tip = el("p", { class: "h-tip" }, say(today)), W = 30, H = 110;
  const chart = svgEl("svg", { class: "h-chart", viewBox: `0 0 ${W * days.length} ${H + 20}`, role: "img", "aria-label": `Paid per day for the last ${days.length} days. The table below has every value.` },
    ...days.map((d, i) => {
      const h = d.paise > 0 ? Math.max(Math.round((d.paise / max) * H), 4) : 2;
      const g = svgEl("g", {}, svgEl("rect", { class: "hit", x: i * W, y: 0, width: W, height: H + 20 }), svgEl("rect", { class: d.paise > 0 ? "b" + (d === today ? " t" : "") : "z", x: i * W + 4, y: H - h, width: W - 8, height: h, rx: h > 4 ? 3 : 0 }));
      if (i % 4 === 1) { const t = svgEl("text", { x: i * W + W / 2, y: H + 15, "text-anchor": "middle" }); t.textContent = String(Number(d.day.slice(8))); if (i === days.length - 1) t.textContent = "Today"; g.append(t); }
      g.addEventListener("pointerenter", () => { tip.textContent = say(d); }); g.addEventListener("pointerleave", () => { tip.textContent = say(today); });
      return g;
    }));
  return el("section", { class: "h-sec" }, el("h2", {}, `Paid in the last ${days.length} days`), el("div", { class: "h-money" },
    el("p", { class: "h-fig" }, rs(total)), el("p", { class: "sub" }, `${nOrders(days.reduce((s, d) => s + d.orders, 0))} in India, after refunds`), chart, tip,
    el("details", {}, el("summary", {}, "See the numbers"), el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, "Day"), el("th", { class: "num" }, "Orders"), el("th", { class: "num" }, "Paid"))),
      el("tbody", {}, [...days].reverse().map((d) => el("tr", {}, el("td", {}, dayText(d.day)), el("td", { class: "num" }, String(d.orders)), el("td", { class: "num" }, rs(d.paise)))))))));
}

function latestSection(orders) {
  return el("section", { class: "h-sec h-wide" }, el("h2", {}, "Latest orders"),
    ...(orders.length ? orders.slice(0, 6).map((o) => el("button", { class: "h-row", type: "button", onclick: () => openOrder(o.id) },
      el("b", {}, o.name || "Guest"), el("b", {}, orderMoney(o, o.total)), el("span", { class: "sub" }, `${when(o.created_at)} · ${itemsText(o)}`), el("span", {}, payPill(o), fulPill(o)))) : [el("p", { class: "h-clear" }, "No orders yet.")]),
    el("div", { class: "h-foot" }, el("a", { class: "btn small", href: "#/orders" }, "See all orders")));
}

let homeOn = false, homeSeq = 0;
async function loadHome() {
  const mine = ++homeSeq, head = el("div", { class: "pv-head" }, el("div", {}, el("h1", { class: "pv-title" }, "Home"), el("p", { class: "sub" }, new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Kolkata" }))));
  try {
    const [d, list] = await Promise.all([api("/api/home"), api("/api/orders")]);
    if (mine === homeSeq) $("home-root").replaceChildren(head, el("div", { class: "h-grid" }, todoSection(d), moneySection(d.days), latestSection(list.orders)));
  } catch (e) { if (mine === homeSeq) $("home-root").replaceChildren(head, loadError("Could not load Home: " + e.message, loadHome)); }
}
window.homeVisible = (on) => { homeOn = on; if (on) loadHome(); };
$("opanel").addEventListener("close", () => { if (homeOn) loadHome(); }); // the order may have moved on

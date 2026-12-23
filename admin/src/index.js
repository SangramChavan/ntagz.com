// NTAGZ admin Worker: auth, order management API, and gated static admin UI.
// Every /api/* route except auth/request + auth/verify requires a valid session, re-checked against the
// admin allowlist on each request. All SQL is parameterised. No CORS headers: same-origin only.

import PRICING from "../../functions/lib/pricing.js"; // the same engine the payments Worker charges with
import DISPATCH from "../../functions/lib/dispatch.js"; // the same working-day engine the payments Worker promises with
import DELIVERY from "../../functions/lib/delivery.js"; // the same Pune-origin transit table the payments Worker estimates with
import LOYALTY from "../../functions/lib/loyalty.js"; // spending tiers: same derivation as the storefront
import POINTS from "../../functions/lib/points.js"; // rewards wallet: reconciled from orders after every payment / status / refund change
import { notify, STATUS_EVENT } from "./notify.js";
import * as OEDIT from "./order-edit.js"; // edit quantity / unit price on an unpaid, unshipped order (rules + maths; the write is below)
import * as INTLADM from "./intl-admin.js"; // international orders: quotations, destination review, payments, settings, enquiries
import { membershipRoute, tick as membershipTick } from "./membership.js"; // Rewards Membership admin (/api/points, /api/members)
import { crmRoute, crmScheduled, crmWebhook } from "./crm/index.js"; // Customers / CRM (all under /api/crm/)
import { payLinkRoute } from "./paylinks.js"; // payment links: create, track, remind (under /api/paylinks)
import { adminV1 } from "../../packages/platform-core/src/http.js";
import { quotePaymentLink } from "./quote-order.js"; // accepted quotation -> payment link (reuses the pay-links tool)
import { flushOutbox } from "../../packages/platform-core/src/mail.js"; // partner emails: sent after changes, retried here every 15 min
import { ALERT_CRON, queueOrderAlerts } from "./order-alerts.js"; // "new order" email to the super admin
import { processDue as commissionsDue } from "../../packages/platform-core/src/commissions.js"; // release approved commissions after their hold, apply refunds // partner network: applications, approvals, activation (under /api/v1/admin/)

const SESSION_TTL = 12 * 3600;
const OTP_TTL = 600;
const COOKIE = "ntagz_admin";
// ── Fulfilment workflow (server-enforced) ────────────────────────────
// orders.status is the fulfilment status; payment state lives in separate columns and is never changed by these transitions.
const STATUS_LABEL = {
  placed: "Order placed", confirmed: "Confirmed", processing: "Processing", packed: "Packed", shipped: "Shipped",
  out_for_delivery: "Out for delivery", delivered: "Delivered", on_hold: "On hold", cancelled: "Cancelled",
  delivery_failed: "Delivery failed", returned: "Returned",
  preorder_confirmed: "Pre-order confirmed", awaiting_stock: "Awaiting stock", ready_to_pack: "Ready to pack",
};
const FULFILMENT = Object.keys(STATUS_LABEL);
// Orders do not have to pass through every stage: forward skips are allowed where a stage can be unnecessary.
const TRANSITIONS = {
  placed: ["confirmed", "on_hold", "cancelled"],
  confirmed: ["processing", "packed", "shipped", "on_hold", "cancelled"],
  processing: ["packed", "shipped", "on_hold", "cancelled"],
  packed: ["shipped", "on_hold", "cancelled"],
  shipped: ["out_for_delivery", "delivered", "delivery_failed", "returned"],
  out_for_delivery: ["delivered", "delivery_failed"],
  delivery_failed: ["out_for_delivery", "shipped", "returned", "cancelled"],
  delivered: ["returned"],
  on_hold: ["confirmed", "processing", "packed", "preorder_confirmed", "awaiting_stock", "ready_to_pack", "cancelled"],
  preorder_confirmed: ["awaiting_stock", "ready_to_pack", "on_hold", "cancelled"],
  awaiting_stock: ["ready_to_pack", "on_hold", "cancelled"],
  ready_to_pack: ["processing", "packed", "shipped", "on_hold", "cancelled"],
  cancelled: [], returned: [],
};
const ACTION_LABEL = {
  confirmed: "Confirm Order", processing: "Mark as Processing", packed: "Mark as Packed", shipped: "Ship Order",
  out_for_delivery: "Mark as Out for Delivery", delivered: "Mark as Delivered", on_hold: "Put On Hold",
  cancelled: "Cancel Order", returned: "Mark as Returned", delivery_failed: "Mark Delivery Failed",
  preorder_confirmed: "Confirm Pre-order", awaiting_stock: "Mark Awaiting Stock", ready_to_pack: "Mark Ready to Pack",
};
const PREORDER_ONLY = ["preorder_confirmed", "awaiting_stock", "ready_to_pack"];
const NEEDS_CONFIRM = ["cancelled", "returned", "delivery_failed", "on_hold"];
// Pre-order stages are only offered on pre-orders (the server still accepts them from any allowed state).
const allowedActions = (status, isPre) => (TRANSITIONS[status] || []).filter((to) => isPre || !PREORDER_ONLY.includes(to)).map((to) => ({ to, label: ACTION_LABEL[to], confirm: NEEDS_CONFIRM.includes(to), form: to === "shipped" }));
const VIEWS = { // admin filter chips -> SQL (fixed fragments; never built from request text)
  new: "status IN ('placed','confirmed')", paid: "payment_status='paid'",
  payment_pending: "payment_status='unpaid' AND status NOT IN ('cancelled','returned')",
  processing: "status='processing'", packed: "status='packed'", shipped: "status='shipped'", out_for_delivery: "status='out_for_delivery'",
  delivered: "status='delivered'",
  to_confirm: "status='placed'", to_pack: "status IN ('confirmed','processing','ready_to_pack')", to_ship: "status='packed'", in_transit: "status IN ('shipped','out_for_delivery')",
  attention: "status IN ('on_hold','delivery_failed')", preorder_wait: "status IN ('preorder_confirmed','awaiting_stock')",
  on_hold: "status='on_hold'", awaiting_stock: "status='awaiting_stock'", cancelled: "status='cancelled'", returned: "status='returned'", preorders: "is_preorder=1",
};
const SORTS = { created_at: "created_at", total: "total", name: "name" };
const PAGE_SIZE = 25;
const IST_OFFSET = 19800;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const now = () => Math.floor(Date.now() / 1000);

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://www.ntagz.com https://ntagz.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SEC_HEADERS, ...extra },
  });
}
const fail = (status, error) => json({ error }, status);

function cookieOf(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : "";
}

function allowlist(env) {
  return (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

async function session(request, env) {
  const token = cookieOf(request, COOKIE);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await env.DB.prepare("SELECT email FROM admin_sessions WHERE token_hash=? AND expires_at>?")
    .bind(await sha256(token), now()).first();
  // Authorisation is checked on every request: removing an email from the allowlist revokes access at once.
  return row && allowlist(env).includes(row.email) ? row.email : null;
}

async function sendOtp(email, otp, env) {
  if (env.DEV_OTP_ECHO === "1") return otp; // local testing only; never set in production
  if (!env.RESEND_API_KEY) return null;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "ntagz admin <hello@ntagz.com>",
      to: [email],
      subject: "Your ntagz admin sign-in code",
      html: `<p style="font-family:sans-serif">Your admin sign-in code is <strong style="font-size:28px;letter-spacing:6px">${otp}</strong>. It expires in 10 minutes.</p>`,
    }),
  }).catch(() => null);
  if (!res || !res.ok) console.error("admin otp email failed", res && res.status);
  return null;
}

// ── Auth ──────────────────────────────────────────────────────────────
async function authRequest(body, env) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
  const reply = { sent: true }; // identical response whether or not the email is allowed
  if (!allowlist(env).includes(email)) return json(reply);
  const recent = await env.DB.prepare("SELECT count(*) c FROM admin_otps WHERE email=? AND created_at>?")
    .bind(email, now() - 900).first();
  if (recent.c >= 3) return fail(429, "Too many requests. Try again in a few minutes.");
  const otp = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await env.DB.prepare("DELETE FROM admin_otps WHERE expires_at<?").bind(now()).run();
  await env.DB.prepare("INSERT INTO admin_otps (id,email,otp_hash,expires_at) VALUES (?,?,?,?)")
    .bind(crypto.randomUUID(), email, await sha256(`${email}:${otp}`), now() + OTP_TTL).run();
  const echoed = await sendOtp(email, otp, env);
  return json(echoed ? { ...reply, dev_otp: echoed } : reply);
}

async function authVerify(body, env) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
  const otp = typeof body.otp === "string" ? body.otp.trim() : "";
  if (!/^\d{6}$/.test(otp) || !allowlist(env).includes(email)) return fail(401, "Invalid or expired code");
  const row = await env.DB.prepare(
    "SELECT id, otp_hash, attempts FROM admin_otps WHERE email=? AND expires_at>? ORDER BY created_at DESC LIMIT 1"
  ).bind(email, now()).first();
  if (!row || row.attempts >= 5) return fail(401, "Invalid or expired code");
  const burn = await env.DB.prepare("UPDATE admin_otps SET attempts=attempts+1 WHERE id=? AND attempts<5").bind(row.id).run(); // atomic: parallel guesses cannot exceed 5
  if (burn.meta.changes !== 1 || !safeEqual(row.otp_hash, await sha256(`${email}:${otp}`))) return fail(401, "Invalid or expired code");
  await env.DB.prepare("DELETE FROM admin_otps WHERE email=?").bind(email).run(); // single use
  const token = randomHex(32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at<?").bind(now()),
    env.DB.prepare("INSERT INTO admin_sessions (token_hash,email,expires_at) VALUES (?,?,?)")
      .bind(await sha256(token), email, now() + SESSION_TTL),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action) VALUES (?,?,'login')").bind(crypto.randomUUID(), email),
  ]);
  return json({ ok: true, email }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL}`,
  });
}

// ── Orders ────────────────────────────────────────────────────────────
const COLS = "id,txn_id,quote_ref,name,phone,email,address,pincode,state,gstin,items_json,subtotal,gst,total," +
  "payment_method,payment_status,paid_paise,status,tracking_id,courier,is_preorder,expected_dispatch," +
  "processing_target_days,priority_build,promised_dispatch,created_at,updated_at";

function parseItems(json_) {
  try { const a = JSON.parse(json_); return Array.isArray(a) ? a : []; } catch { return []; }
}
const shape = (o) => ({ ...o, items: parseItems(o.items_json), items_json: undefined, outstanding_paise: Math.max(0, o.total - o.paid_paise) });

function dayStart(s, endOfDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || "")) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(t) ? null : Math.floor(t / 1000) - IST_OFFSET + (endOfDay ? 86400 : 0);
}

function filters(sp, intl = false) {
  const where = [], bind = [];
  const q = (sp.get("q") || "").trim().slice(0, 100);
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(id LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\' OR phone LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR txn_id LIKE ?1 ESCAPE '\\' OR quote_ref LIKE ?1 ESCAPE '\\' OR tracking_id LIKE ?1 ESCAPE '\\' OR EXISTS (SELECT 1 FROM shipments sh WHERE sh.order_id=orders.id AND sh.awb LIKE ?1 ESCAPE '\\'))");
    bind.push(like);
  }
  const eq = (param, col, allowed) => {
    const v = sp.get(param);
    if (v && allowed.includes(v)) { bind.push(v); where.push(`${col}=?${bind.length}`); }
  };
  eq("payment_status", "payment_status", ["unpaid", "paid"]);
  eq("payment_method", "payment_method", ["razorpay", "payu", "cash", "cod", "upi", "bank", "whatsapp"]);
  eq("fulfilment", "status", FULFILMENT);
  if (intl) { // market / destination / quotation filters exist only once migration 0019 is applied
    eq("market", "market", ["IN", "INTL"]); eq("quote_status", "quote_status", ["required", "sent", "accepted", "declined", "expired"]);
    const c = (sp.get("country") || "").toUpperCase(); if (/^[A-Z]{2}$/.test(c)) { bind.push(c); where.push(`country=?${bind.length}`); }
  }
  const dv = sp.get("dispatch");
  if (dv === "dispatched") where.push("status IN ('shipped','out_for_delivery','delivered')");
  else if (dv === "not_dispatched") where.push("status NOT IN ('shipped','out_for_delivery','delivered','cancelled','returned')");
  const view = sp.get("view");
  if (view && VIEWS[view]) where.push(`(${VIEWS[view]})`);
  const from = dayStart(sp.get("from"), false), to = dayStart(sp.get("to"), true);
  if (from !== null) { bind.push(from); where.push(`created_at>=?${bind.length}`); }
  if (to !== null) { bind.push(to); where.push(`created_at<?${bind.length}`); }
  return { sql: where.length ? "WHERE " + where.join(" AND ") : "", bind };
}

// Orders store product ids only; the admin shows the product's name (falls back to the id if the product is gone).
async function nameItems(orders, env) {
  const ids = [...new Set(orders.flatMap((o) => o.items.map((i) => i.id)).filter((x) => typeof x === "string"))].slice(0, 90); // D1 allows 100 bound values
  if (!ids.length) return orders;
  const { results } = await env.DB.prepare(`SELECT id,name FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
  const names = Object.fromEntries(results.map((p) => [p.id, p.name]));
  return orders.map((o) => ({ ...o, items: o.items.map((i) => ({ ...i, name: i.name || names[i.id] })) }));
}

// Home: how many orders wait at each step, stock warnings, and what was paid per day (India orders, rupees; IST days).
const HOME_DAYS = 14;
const HOME_VIEWS = ["to_confirm", "to_pack", "to_ship", "in_transit", "delivered", "payment_pending", "attention", "preorder_wait", "preorders"];
async function home(env) {
  const intl = await INTLADM.hasIntl(env), inr = intl ? " AND market='IN'" : "";
  const today = Math.floor((now() + IST_OFFSET) / 86400), from = (today - HOME_DAYS + 1) * 86400 - IST_OFFSET;
  const [counts, days, stock] = await Promise.all([
    env.DB.prepare(`SELECT count(*) "all", ${HOME_VIEWS.map((v) => `coalesce(sum(${VIEWS[v]}),0) ${v}`).join(", ")},
      coalesce(sum(CASE WHEN ${VIEWS.payment_pending}${inr} THEN total-paid_paise ELSE 0 END),0) owed_paise${intl ? ", coalesce(sum(market='INTL' AND quote_status='required' AND status NOT IN ('cancelled','returned')),0) quotes_needed" : ""} FROM orders`).first(),
    env.DB.prepare(`SELECT CAST((created_at+${IST_OFFSET})/86400 AS INTEGER) d, count(*) n, sum(paid_paise-refunded_paise) paise FROM orders
      WHERE created_at>=? AND payment_status='paid' AND status NOT IN ('cancelled','returned')${inr} GROUP BY d`).bind(from).all(),
    env.DB.prepare("SELECT coalesce(sum(stock_qty<=0),0) out, coalesce(sum(stock_qty>0 AND stock_qty<=low_stock_threshold),0) low FROM products WHERE active=1 AND track_stock=1").first(),
  ]);
  const byDay = new Map(days.results.map((r) => [r.d, r]));
  return json({ counts, stock, days: Array.from({ length: HOME_DAYS }, (_, i) => {
    const d = today - HOME_DAYS + 1 + i, r = byDay.get(d);
    return { day: new Date(d * 86400000).toISOString().slice(0, 10), orders: r ? r.n : 0, paise: r ? r.paise : 0 };
  }) });
}

async function listOrders(sp, env) {
  const intl = await INTLADM.hasIntl(env), cols = COLS + (intl ? INTLADM.INTL_COLS : "");
  const { sql, bind } = filters(sp, intl);
  const page = Math.max(1, parseInt(sp.get("page"), 10) || 1);
  const col = SORTS[sp.get("sort")] || "created_at";
  const dir = sp.get("dir") === "asc" ? "ASC" : "DESC";
  const total = (await env.DB.prepare(`SELECT count(*) c FROM orders ${sql}`).bind(...bind).first()).c;
  const { results } = await env.DB.prepare(
    `SELECT ${cols} FROM orders ${sql} ORDER BY ${col} ${dir}, id LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`
  ).bind(...bind).all();
  return json({ orders: await nameItems(results.map(shape), env), page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total });
}

async function getOrder(id, env) {
  const intl = await INTLADM.hasIntl(env);
  const o = await env.DB.prepare(`SELECT ${COLS}${intl ? INTLADM.INTL_COLS : ""} FROM orders WHERE id=?`).bind(id).first();
  if (!o) return null;
  const tok = (await env.DB.prepare("SELECT track_token FROM orders WHERE id=?").bind(id).first())?.track_token; // detail only, never in COLS/list/CSV
  const pays = await env.DB.prepare(`SELECT method,amount_paise,recorded_by,reference,created_at${intl ? ",currency" : ""} FROM payments WHERE order_id=? ORDER BY created_at`)
    .bind(id).all();
  const ships = await env.DB.prepare("SELECT id,courier,awb,tracking_url,shipped_on,est_delivery,notes,created_by,created_at,updated_at FROM shipments WHERE order_id=? ORDER BY created_at, rowid").bind(id).all();
  const revs = ships.results.length
    ? await env.DB.prepare(`SELECT shipment_id,changed_by,changes,created_at FROM shipment_revisions WHERE shipment_id IN (${ships.results.map(() => "?").join(",")}) ORDER BY created_at`).bind(...ships.results.map((x) => x.id)).all()
    : { results: [] };
  const events = await env.DB.prepare("SELECT kind,status,note,public_note,customer_visible,actor,created_at FROM order_events WHERE order_id=? ORDER BY created_at, rowid").bind(id).all();
  const shipments = ships.results.map((x) => ({ ...x, revisions: revs.results.filter((r) => r.shipment_id === x.id).map((r) => ({ changed_by: r.changed_by, changes: JSON.parse(r.changes), created_at: r.created_at })) }));
  // Timeline = synthesised "placed" + recorded payments + recorded events, oldest first.
  const timeline = [
    { kind: "placed", label: "Order placed", at: o.created_at },
    ...pays.results.map((p) => ({ kind: "payment", label: `Payment received (${p.method})`, at: p.created_at, actor: p.recorded_by })),
    ...events.results.map((e) => ({ kind: e.kind, status: e.status, label: e.kind === "dispatch" ? "Expected dispatch" : INTLADM.eventLabel(e) || STATUS_LABEL[e.status] || e.kind, note: e.note, public_note: e.public_note, customer_visible: !!e.customer_visible, actor: e.actor, at: e.created_at })),
  ].sort((x, y) => x.at - y.at);
  const lines = await env.DB.prepare("SELECT l.product_id,p.name,l.ready_qty,l.pre_qty FROM order_stock_lines l LEFT JOIN products p ON p.id=l.product_id WHERE l.order_id=? ORDER BY l.rowid").bind(id).all();
  const notifications = (await env.DB.prepare("SELECT event,status,detail,subject,created_at FROM notifications WHERE order_id=? ORDER BY created_at, rowid").bind(id).all()).results;
  return { ...(await nameItems([shape(o)], env))[0], edit: await editInfo(env, id), transit_days: DELIVERY.transitFor(o.pincode, !!o.priority_build), notifications, stock_lines: lines.results.map((l) => ({ ...l, name: l.name || l.product_id })), ...(await INTLADM.orderExtras(env, o)), ...(tok ? { track_url: `https://ntagz.com/${o.market === "INTL" ? "order/international.html" : "track.html"}?o=${id}&t=${tok}` } : {}), is_preorder: !!o.is_preorder, payments: pays.results, shipments, timeline, actions: allowedActions(o.status, !!o.is_preorder), status_label: STATUS_LABEL[o.status] || o.status };
}

const MANUAL_ORDER_METHODS = ["cash", "cod", "upi", "bank", "whatsapp"];

// Records money received outside the gateways. Cash/COD: confirm the exact outstanding amount. UPI/bank/WhatsApp orders:
// also say which of upi|bank it arrived by and give a reference (e.g. UTR). Gateway (razorpay/payu) orders are never eligible.
async function paymentReceived(id, body, actor, env) {
  const confirmed = Number(body.confirm_amount_paise);
  const key = typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 64) : "";
  if (!Number.isInteger(confirmed) || confirmed <= 0 || !key) return fail(400, "Missing confirmation");
  const o = await env.DB.prepare("SELECT total,paid_paise,status,payment_method,payment_status FROM orders WHERE id=?").bind(id).first();
  if (!o) return fail(404, "Order not found");
  const orderMethod = (o.payment_method || "").toLowerCase();
  if (!MANUAL_ORDER_METHODS.includes(orderMethod)) return fail(409, "Online gateway payments cannot be marked received here");
  if (o.status === "cancelled") return fail(409, "Order is cancelled");
  if (o.payment_status === "paid") return fail(409, "Order is already fully paid");
  if (orderMethod === "cod" && o.status !== "delivered") return fail(409, "Cash on delivery can only be recorded after delivery");
  let method = orderMethod, reference = null;
  if (["upi", "bank", "whatsapp"].includes(orderMethod)) {
    method = typeof body.method === "string" ? body.method.toLowerCase() : "";
    if (!["upi", "bank"].includes(method)) return json({ error: "Choose UPI or bank transfer", fields: { method: "Choose UPI or bank transfer" } }, 400);
    reference = sanitiseText(body.reference, 64);
    if (reference.length < 3) return json({ error: "Enter the payment reference (e.g. UTR)", fields: { reference: "Reference is required" } }, 400);
  } else reference = sanitiseText(body.reference, 64) || null;
  const outstanding = o.total - o.paid_paise;
  if (outstanding <= 0 || outstanding !== confirmed) return fail(409, "Outstanding amount has changed. Refresh and confirm again.");

  const pid = crypto.randomUUID();
  // One atomic batch; every statement is guarded by the same trusted-row conditions, so a concurrent or repeated
  // confirmation inserts nothing (and the unique manual-payment index backs this up at the schema level).
  const guard = `FROM orders WHERE id=?1 AND payment_status='unpaid' AND paid_paise=?2 AND total-paid_paise=?3
                   AND status<>'cancelled' AND lower(payment_method) IN ('cash','cod','upi','bank','whatsapp')
                   AND (lower(payment_method)<>'cod' OR status='delivered')`;
  const res = await env.DB.batch([
    env.DB.prepare(`INSERT INTO payments (id,order_id,method,amount_paise,recorded_by,idempotency_key,reference)
                    SELECT ?4, id, ?7, total-paid_paise, ?5, ?6, ?8 ${guard}`)
      .bind(id, o.paid_paise, confirmed, pid, actor, key, method, reference),
    env.DB.prepare(`UPDATE orders SET paid_paise=total, payment_status='paid', payment_method=?4, updated_at=unixepoch()
                    WHERE id=?1 AND payment_status='unpaid' AND paid_paise=?2 AND EXISTS (SELECT 1 FROM payments WHERE id=?3)`)
      .bind(id, o.paid_paise, pid, method),
    env.DB.prepare(`INSERT INTO audit_log (id,actor,action,order_id,detail)
                    SELECT ?1,?2,'payment_received',?3,?4 WHERE EXISTS (SELECT 1 FROM payments WHERE id=?5)`)
      .bind(crypto.randomUUID(), actor, id, JSON.stringify({ amount_paise: confirmed, method, reference }), pid),
  ]).catch(() => null);
  if (!res || res[0].meta.changes !== 1) return fail(409, "Payment was not recorded. It may already have been confirmed.");
  await notify(env, id, "payment_confirmed", pid);
  await tierSyncFor(env, id, "order paid");
  await pointsSyncFor(env, id);
  return json(await getOrder(id, env));
}

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
function cleanTrackingUrl(v) {
  if (v === undefined || v === null || String(v).trim() === "") return { ok: true, value: null };
  try {
    const u = new URL(String(v).trim());
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".") || /^[\d.]+$/.test(u.hostname) || u.href.length > 300) return { ok: false };
    return { ok: true, value: u.href };
  } catch { return { ok: false }; }
}
const AWB_RE = /^[A-Za-z0-9][A-Za-z0-9\-_/ ]{1,38}[A-Za-z0-9]$/;
const COURIER_RE = /^[A-Za-z0-9][A-Za-z0-9 .&'()-]{1,59}$/;

// Validates shipment fields. `partial` = only the fields present (used for corrections).
function validateShipment(b, partial) {
  const f = {}, errors = {};
  const has = (k) => !partial || b[k] !== undefined;
  if (has("courier")) { const v = text(b.courier, 60); if (!COURIER_RE.test(v)) errors.courier = "Enter the courier name"; else f.courier = v; }
  if (has("awb")) { const v = text(b.awb, 40); if (!AWB_RE.test(v)) errors.awb = "Enter a valid AWB / tracking number (3–40 letters, numbers, - _ /)"; else f.awb = v; }
  if (b.tracking_url !== undefined) { const t = cleanTrackingUrl(b.tracking_url); if (!t.ok) errors.tracking_url = "Paste a full https:// tracking link from the courier"; else f.tracking_url = t.value; }
  if (has("shipped_on")) { const v = text(b.shipped_on, 10); if (!validDate(v)) errors.shipped_on = "Enter the shipping date"; else f.shipped_on = v; }
  if (b.est_delivery !== undefined) { const v = text(b.est_delivery, 10); if (v && !validDate(v)) errors.est_delivery = "Enter a valid date"; else f.est_delivery = v || null; }
  if (b.notes !== undefined) f.notes = text(b.notes, 500) || null;
  if (f.shipped_on && f.est_delivery && f.est_delivery < f.shipped_on) errors.est_delivery = "Estimated delivery cannot be before the shipping date";
  return { f, errors };
}
const dupKey = async (env, orderId, key) => !!(await env.DB.prepare("SELECT 1 FROM order_events WHERE order_id=? AND idempotency_key=?").bind(orderId, key).first());
const keyOf = (b) => (typeof b.idempotency_key === "string" && b.idempotency_key ? b.idempotency_key.slice(0, 64) : "");

// Status change (everything except shipping, which needs the shipment form). Guarded by the status we validated against and by
// a unique idempotency key, so repeated submits and races cannot create duplicate timeline events.
async function isIntlOrder(env, id) {
  return (await INTLADM.hasIntl(env)) && (await env.DB.prepare("SELECT market FROM orders WHERE id=?").bind(id).first())?.market === "INTL";
}

async function changeStatus(id, body, actor, env) {
  const to = body.to ?? body.status;
  if (!FULFILMENT.includes(to)) return fail(400, "Invalid status");
  if (to === "shipped") return fail(400, "Use the shipment form to ship an order");
  const key = keyOf(body) || crypto.randomUUID();
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first();
  if (!o) return fail(404, "Order not found");
  if (await dupKey(env, id, key)) return json(await getOrder(id, env)); // same request replayed
  if (!(TRANSITIONS[o.status] || []).includes(to)) return fail(409, `An order that is ${STATUS_LABEL[o.status] || o.status} cannot be changed to ${STATUS_LABEL[to]}`);
  if (["cancelled", "returned"].includes(to) && body.confirm !== true) return fail(400, "Please confirm this action");
  const note = text(body.note, 500) || null, pub = text(body.public_note, 300) || null;
  const eid = crypto.randomUUID();
  let res;
  try {
    const stmts = [
      env.DB.prepare(`INSERT INTO order_events (id,order_id,kind,status,note,public_note,actor,idempotency_key)
                      SELECT ?1,id,'status',?2,?3,?4,?5,?6 FROM orders WHERE id=?7 AND status=?8`).bind(eid, to, note, pub, actor, key, id, o.status),
      env.DB.prepare("UPDATE orders SET status=?1, updated_at=unixepoch() WHERE id=?2 AND status=?3 AND EXISTS (SELECT 1 FROM order_events WHERE id=?4)").bind(to, id, o.status, eid),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) SELECT ?1,?2,'status',?3,?4 WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?5)").bind(crypto.randomUUID(), actor, id, JSON.stringify({ from: o.status, to }), eid),
    ];
    // Cancel gives its stock reservation back in the same batch. Order matters: the movement row reads stock before the update.
    // Every statement needs this request's event (so only the winner of a race releases) and unreleased lines (so it happens once).
    if (to === "cancelled") stmts.push(
      env.DB.prepare(`INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,reference,admin,idempotency_key)
                      SELECT lower(hex(randomblob(16))),l.product_id,'in',l.ready_qty,p.stock_qty,p.stock_qty+l.ready_qty,'Order cancelled',l.order_id,?2,'cancel-'||l.order_id
                      FROM order_stock_lines l JOIN products p ON p.id=l.product_id
                      WHERE l.order_id=?1 AND l.released=0 AND l.ready_qty>0 AND EXISTS (SELECT 1 FROM order_events WHERE id=?3)`).bind(id, actor, eid),
      env.DB.prepare(`UPDATE products SET stock_qty=stock_qty+(SELECT l.ready_qty FROM order_stock_lines l WHERE l.order_id=?1 AND l.product_id=products.id),
                        preordered_qty=max(preordered_qty-(SELECT l.pre_qty FROM order_stock_lines l WHERE l.order_id=?1 AND l.product_id=products.id),0), updated_at=unixepoch()
                      WHERE id IN (SELECT product_id FROM order_stock_lines WHERE order_id=?1 AND released=0) AND EXISTS (SELECT 1 FROM order_events WHERE id=?2)`).bind(id, eid),
      env.DB.prepare("UPDATE order_stock_lines SET released=1 WHERE order_id=?1 AND released=0 AND EXISTS (SELECT 1 FROM order_events WHERE id=?2)").bind(id, eid));
    res = await env.DB.batch(stmts);
  } catch { return json(await getOrder(id, env)); } // unique-key race: another identical request won
  if (res[0].meta.changes !== 1) return fail(409, "The order changed while you were working. Refresh and try again.");
  if (STATUS_EVENT[to]) await notify(env, id, STATUS_EVENT[to], eid, { note: pub });
  else if ((to === "processing" || to === "cancelled") && (await isIntlOrder(env, id))) await notify(env, id, to === "processing" ? "intl_processing" : "intl_cancelled", eid, { note: pub });
  if (to === "cancelled" || to === "returned") await tierSyncFor(env, id, `order ${to}`);
  await pointsSyncFor(env, id);
  return json(await getOrder(id, env));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const prettyDate = (d) => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

// Expected dispatch date for a pre-order (a planning date, not a delivery promise). Recorded as a customer-visible event.
async function setDispatch(id, body, actor, env) {
  const key = keyOf(body);
  if (!key) return fail(400, "Missing idempotency key");
  const d = body.expected_dispatch === undefined || body.expected_dispatch === null ? "" : text(body.expected_dispatch, 10);
  if (d && !validDate(d)) return json({ error: "Enter a valid date", fields: { expected_dispatch: "Enter a valid date" } }, 400);
  const o = await env.DB.prepare("SELECT status,is_preorder FROM orders WHERE id=?").bind(id).first();
  if (!o) return fail(404, "Order not found");
  if (await dupKey(env, id, key)) return json(await getOrder(id, env));
  if (!o.is_preorder) return fail(409, "Only pre-orders have an expected dispatch date");
  if (["cancelled", "returned", "delivered"].includes(o.status)) return fail(409, `This order is ${STATUS_LABEL[o.status].toLowerCase()}`);
  const pub = text(body.public_note, 300) || (d ? `Expected dispatch: ${prettyDate(d)}` : "Expected dispatch date removed");
  const eid = crypto.randomUUID();
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare(`INSERT INTO order_events (id,order_id,kind,status,public_note,customer_visible,actor,idempotency_key)
                      SELECT ?1,id,'dispatch',status,?2,1,?3,?4 FROM orders WHERE id=?5 AND is_preorder=1 AND status=?6`).bind(eid, pub, actor, key, id, o.status),
      env.DB.prepare("UPDATE orders SET expected_dispatch=?1, updated_at=unixepoch() WHERE id=?2 AND EXISTS (SELECT 1 FROM order_events WHERE id=?3)").bind(d || null, id, eid),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) SELECT ?1,?2,'dispatch',?3,?4 WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?5)").bind(crypto.randomUUID(), actor, id, JSON.stringify({ expected_dispatch: d || null }), eid),
    ]);
  } catch { return json(await getOrder(id, env)); }
  if (res[0].meta.changes !== 1) return fail(409, "The order changed while you were working. Refresh and try again.");
  await notify(env, id, "dispatch_updated", eid, { note: pub });
  return json(await getOrder(id, env));
}

// Ship: creates a shipment (courier + AWB + optional tracking link) and moves the order to Shipped. Another shipment can be
// added to an order that is already shipped (split shipments). Tracking links are stored exactly as pasted, never invented.
async function shipOrder(id, body, actor, env) {
  const { f, errors } = validateShipment(body, false);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted fields", fields: errors }, 400);
  const key = keyOf(body);
  if (!key) return fail(400, "Missing idempotency key");
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first();
  if (!o) return fail(404, "Order not found");
  if (await dupKey(env, id, key)) return json(await getOrder(id, env));
  const guard = await INTLADM.shipGuard(env, id, body); // international: quotation accepted + paid, or an explicit recorded override
  if (guard && guard.error) return fail(409, guard.error);
  const addExtra = ["shipped", "out_for_delivery"].includes(o.status); // additional parcel for an order already on its way
  if (!addExtra && !(TRANSITIONS[o.status] || []).includes("shipped")) return fail(409, `An order that is ${STATUS_LABEL[o.status] || o.status} cannot be shipped`);
  if (await env.DB.prepare("SELECT 1 FROM shipments WHERE order_id=? AND lower(awb)=lower(?)").bind(id, f.awb).first()) return json({ error: "This AWB is already on the order", fields: { awb: "This AWB is already on the order" } }, 409);
  const note = text(body.note, 500) || null, pub = text(body.public_note, 300) || null;
  const eid = crypto.randomUUID(), sid = crypto.randomUUID();
  const newStatus = addExtra ? o.status : "shipped";
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare(`INSERT INTO order_events (id,order_id,kind,status,note,public_note,actor,idempotency_key)
                      SELECT ?1,id,'shipment',?2,?3,?4,?5,?6 FROM orders WHERE id=?7 AND status=?8`).bind(eid, newStatus, note, pub, actor, key, id, o.status),
      env.DB.prepare(`INSERT INTO shipments (id,order_id,courier,awb,tracking_url,shipped_on,est_delivery,notes,created_by)
                      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?10)`).bind(sid, id, f.courier, f.awb, f.tracking_url ?? null, f.shipped_on, f.est_delivery ?? null, f.notes ?? null, actor, eid),
      env.DB.prepare("UPDATE orders SET status=?1, courier=?2, tracking_id=?3, updated_at=unixepoch() WHERE id=?4 AND EXISTS (SELECT 1 FROM shipments WHERE id=?5)").bind(newStatus, f.courier, f.awb, id, sid),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) SELECT ?1,?2,'ship',?3,?4 WHERE EXISTS (SELECT 1 FROM shipments WHERE id=?5)").bind(crypto.randomUUID(), actor, id, JSON.stringify({ courier: f.courier, awb: f.awb }), sid),
    ]);
  } catch { return json(await getOrder(id, env)); }
  if (res[0].meta.changes !== 1) return fail(409, "The order changed while you were working. Refresh and try again.");
  if (guard && guard.override) await env.DB.batch([
    env.DB.prepare("UPDATE orders SET dispatch_override_reason=? WHERE id=?").bind(guard.override, id),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) VALUES (?,?,'intl_dispatch_override',?,?)").bind(crypto.randomUUID(), actor, id, JSON.stringify({ reason: guard.override })),
  ]);
  await notify(env, id, "shipped", eid, { courier: f.courier, awb: f.awb, tracking_url: f.tracking_url, est_delivery: f.est_delivery, note: pub });
  return json(await getOrder(id, env));
}

// Correct courier / AWB / link / dates after shipping. Every change is kept in shipment_revisions (who, when, old -> new).
async function correctShipment(id, sid, body, actor, env) {
  const { f, errors } = validateShipment(body, true);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted fields", fields: errors }, 400);
  const cur = await env.DB.prepare("SELECT * FROM shipments WHERE id=? AND order_id=?").bind(sid, id).first();
  if (!cur) return fail(404, "Shipment not found");
  const ord = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first();
  if (["cancelled", "returned"].includes(ord.status)) return fail(409, "This order is closed");
  const changes = {};
  for (const k of Object.keys(f)) if ((f[k] ?? null) !== (cur[k] ?? null)) changes[k] = { from: cur[k] ?? null, to: f[k] ?? null };
  if (!Object.keys(changes).length) return json(await getOrder(id, env));
  if (changes.awb && await env.DB.prepare("SELECT 1 FROM shipments WHERE order_id=? AND lower(awb)=lower(?) AND id<>?").bind(id, f.awb, sid).first())
    return json({ error: "This AWB is already on the order", fields: { awb: "This AWB is already on the order" } }, 409);
  const keys = Object.keys(changes), setSql = keys.map((k) => `${k}=?`).join(","); // column names come from validateShipment's fixed keys
  const latest = await env.DB.prepare("SELECT id FROM shipments WHERE order_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(id).first();
  const stmts = [
    env.DB.prepare(`UPDATE shipments SET ${setSql}, updated_at=unixepoch() WHERE id=? AND order_id=?`).bind(...keys.map((k) => f[k] ?? null), sid, id),
    env.DB.prepare("INSERT INTO shipment_revisions (id,shipment_id,changed_by,changes) VALUES (?,?,?,?)").bind(crypto.randomUUID(), sid, actor, JSON.stringify(changes)),
    env.DB.prepare("INSERT INTO order_events (id,order_id,kind,status,note,customer_visible,actor,idempotency_key) VALUES (?,?,'shipment_update',?,?,0,?,?)")
      .bind(crypto.randomUUID(), id, ord.status, `Shipment corrected: ${keys.join(", ")}`, actor, `corr-${crypto.randomUUID()}`),
  ];
  if (latest && latest.id === sid && (changes.courier || changes.awb)) stmts.push(env.DB.prepare("UPDATE orders SET courier=?, tracking_id=?, updated_at=unixepoch() WHERE id=?").bind(f.courier ?? cur.courier, f.awb ?? cur.awb, id));
  await env.DB.batch(stmts);
  if (await isIntlOrder(env, id)) { // tell an international customer when carrier / tracking details change
    const sh = await env.DB.prepare("SELECT courier,awb,tracking_url,est_delivery,updated_at FROM shipments WHERE id=?").bind(sid).first();
    if (sh) await notify(env, id, "intl_tracking_updated", `track-${sid}-${sh.updated_at}`, { courier: sh.courier, awb: sh.awb, tracking_url: sh.tracking_url, est_delivery: sh.est_delivery });
  }
  return json(await getOrder(id, env));
}

const csvCell = (v) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function exportCsv(sp, env) {
  const intl = await INTLADM.hasIntl(env);
  const { sql, bind } = filters(sp, intl);
  const { results } = await env.DB.prepare(`SELECT ${COLS}${intl ? INTLADM.INTL_COLS : ""} FROM orders ${sql} ORDER BY created_at DESC LIMIT 5000`).bind(...bind).all();
  // total_inr / paid_inr are in the order's own currency: the currency column says which (USD orders are cents, not paise).
  const head = ["order_id", "created", "name", "phone", "email", "address", "pincode", "state", "total_inr", "payment_method", "payment_status", "paid_inr", "fulfilment", "tracking_id", "courier"].concat(intl ? ["currency", "market", "country"] : []);
  const lines = [head.join(",")].concat(results.map((o) => [
    o.id, new Date(o.created_at * 1000).toISOString(), o.name, o.phone, o.email, o.address, o.pincode, o.state,
    (o.total / 100).toFixed(2), o.payment_method, o.payment_status, (o.paid_paise / 100).toFixed(2), o.status, o.tracking_id, o.courier,
    ...(intl ? [o.currency, o.market, o.country] : []),
  ].map(csvCell).join(",")));
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="ntagz-orders.csv"', "Cache-Control": "no-store", ...SEC_HEADERS },
  });
}

// ── Products & inventory ──────────────────────────────────────────────
const PSORTS = { name: "name", price: "price_paise", stock: "stock_qty", updated: "updated_at", newest: "created_at" };
// Defaults for new stock-tracked products (migration 0034 does the same for existing ones).
const PRE_DISPATCH = "Dispatch within 7 days", PRE_MSG = "Out of stock right now. Pre-order and we dispatch within 7 days. Pre-orders are non-refundable.";
const PCOLS = "id,sku,name,description,category,image_url,price_paise,mrp_paise,gst_rate,all_inclusive,unit,stock_qty,low_stock_threshold,active,track_stock,cost_paise,built_in,preorder_enabled,preorder_message,preorder_dispatch,preorder_max,preordered_qty,created_at,updated_at,moq";
const GST_RATES = [0, 5, 12, 18, 28];
const IMAGE_OK = /^(https:\/\/(www\.)?ntagz\.com\/|images\/)[\w\-./]{1,200}$/;

const stockStatus = (p) => (p.stock_qty <= 0 ? "out" : p.stock_qty <= p.low_stock_threshold ? "low" : "in");
const pshape = (p) => ({ ...p, active: !!p.active, track_stock: !!p.track_stock, built_in: !!p.built_in, all_inclusive: !!p.all_inclusive, preorder_enabled: !!p.preorder_enabled, stock_status: stockStatus(p) });

function rupeesToPaise(v) {
  if (typeof v === "string" && v.trim() === "") return null; // blank is "missing", not zero
  const n = typeof v === "string" ? Number(v.trim()) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 10_000_000) return null;
  const paise = Math.round(n * 100);
  return Math.abs(paise - n * 100) < 1e-6 ? paise : null; // at most 2 decimals
}
const intIn = (v, min, max) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

// Returns { f: {column: value}, errors: {field: message} }. `partial` = only validate fields that are present.
function validateProduct(b, partial) {
  const f = {}, errors = {};
  const has = (k) => !partial || b[k] !== undefined;
  if (has("name")) {
    const v = typeof b.name === "string" ? b.name.trim() : "";
    if (v.length < 2 || v.length > 120) errors.name = "Name must be 2–120 characters"; else f.name = v;
  }
  if (has("sku")) {
    const v = typeof b.sku === "string" ? b.sku.trim().toUpperCase() : "";
    if (!/^[A-Z0-9][A-Z0-9._-]{1,31}$/.test(v)) errors.sku = "SKU must be 2–32 letters, numbers, . _ -"; else f.sku = v;
  }
  if (has("description")) {
    const v = b.description === undefined || b.description === null ? "" : b.description;
    if (typeof v !== "string" || v.length > 2000) errors.description = "Description is too long"; else f.description = v.trim();
  }
  if (has("category")) {
    const v = typeof b.category === "string" ? b.category.trim().toLowerCase() : "";
    if (!/^[a-z0-9][a-z0-9 _-]{0,39}$/.test(v)) errors.category = "Category is required (letters and numbers)"; else f.category = v;
  }
  if (has("image_url")) {
    const v = b.image_url === undefined || b.image_url === null ? "" : String(b.image_url).trim();
    if (v && !IMAGE_OK.test(v)) errors.image_url = "Use an images/… path or an https://ntagz.com/… URL"; else f.image_url = v || null;
  }
  if (has("price")) {
    const p = rupeesToPaise(b.price);
    if (p === null) errors.price = "Enter a valid price in rupees (max 2 decimals)"; else f.price_paise = p;
  }
  if (b.mrp !== undefined) {
    if (b.mrp === null || b.mrp === "") f.mrp_paise = null;
    else { const p = rupeesToPaise(b.mrp); if (p === null) errors.mrp = "Enter a valid MRP"; else f.mrp_paise = p; }
  }
  if (b.cost !== undefined) {
    if (b.cost === null || b.cost === "") f.cost_paise = null;
    else { const p = rupeesToPaise(b.cost); if (p === null) errors.cost = "Enter a valid cost price"; else f.cost_paise = p; }
  }
  if (b.loyalty_eligible !== undefined) {
    if (b.loyalty_eligible === true || b.loyalty_eligible === 1) f.loyalty_eligible = 1;
    else if (b.loyalty_eligible === false || b.loyalty_eligible === 0) f.loyalty_eligible = 0;
    else errors.loyalty_eligible = "Invalid";
  }
  if (b.points_eligible !== undefined) { // does buying this product earn Rewards Membership points?
    if (b.points_eligible === true || b.points_eligible === 1) f.points_eligible = 1;
    else if (b.points_eligible === false || b.points_eligible === 0) f.points_eligible = 0;
    else errors.points_eligible = "Invalid";
  }
  if (b.loyalty_max_pct !== undefined) { // ceiling for spending-tier discounts on this product (0 = none); blank = no ceiling
    if (b.loyalty_max_pct === null || b.loyalty_max_pct === "") f.loyalty_max_pct = null;
    else { const n = Number(b.loyalty_max_pct); if (!Number.isFinite(n) || n < 0 || n > 50 || Math.abs(Math.round(n * 100) - n * 100) > 1e-6) errors.loyalty_max_pct = "Enter 0–50 (max 2 decimals)"; else f.loyalty_max_pct = n; }
  }
  if (f.mrp_paise !== undefined && f.mrp_paise !== null && f.price_paise !== undefined && f.mrp_paise < f.price_paise) errors.mrp = "MRP cannot be lower than the selling price";
  if (has("gst_rate")) {
    const v = intIn(b.gst_rate ?? 18, 0, 28);
    if (v === null || !GST_RATES.includes(v)) errors.gst_rate = "GST rate must be 0, 5, 12, 18 or 28"; else f.gst_rate = v;
  }
  if (b.unit !== undefined) {
    const v = typeof b.unit === "string" ? b.unit.trim() : "";
    if (!/^[\w ./-]{1,20}$/.test(v)) errors.unit = "Invalid unit"; else f.unit = v;
  }
  if (b.low_stock_threshold !== undefined) {
    const v = intIn(b.low_stock_threshold, 0, 1_000_000);
    if (v === null) errors.low_stock_threshold = "Threshold must be a whole number, 0 or more"; else f.low_stock_threshold = v;
  }
  if (b.active !== undefined) f.active = b.active ? 1 : 0;
  if (b.track_stock !== undefined) f.track_stock = b.track_stock ? 1 : 0; // 1 = checkout enforces and deducts stock
  if (b.preorder_enabled !== undefined) f.preorder_enabled = b.preorder_enabled ? 1 : 0;
  for (const [k, max] of [["preorder_message", 200], ["preorder_dispatch", 100]]) { // preordered_qty is never writable
    if (b[k] === undefined) continue;
    const v = b[k] === null ? "" : b[k];
    if (typeof v !== "string" || v.trim().length > max) errors[k] = `Keep this under ${max} characters`; else f[k] = v.trim() || null;
  }
  if (b.preorder_max !== undefined) {
    if (b.preorder_max === null || b.preorder_max === "") f.preorder_max = null;
    else { const v = intIn(b.preorder_max, 0, 1_000_000); if (v === null) errors.preorder_max = "Enter a whole number, 0 or more"; else f.preorder_max = v; }
  }
  if (b.moq !== undefined) {
    if (b.moq === null || b.moq === "") f.moq = null;
    else { const v = intIn(b.moq, 1, 100000); if (v === null) errors.moq = "Enter a whole number from 1 to 100000, or leave blank for the default"; else f.moq = v; }
  }
  return { f, errors };
}

// Pre-orders need stock tracking (ready stock ships now, the rest is a pre-order). Checked against the merged result.
function preorderRule(f, cur, errors) {
  const pre = f.preorder_enabled ?? cur.preorder_enabled, track = f.track_stock ?? cur.track_stock;
  if (pre && !track) errors.preorder_enabled = "Turn on stock tracking first";
}

function productFilters(sp) {
  const where = [], bind = [];
  const q = (sp.get("q") || "").trim().slice(0, 100);
  if (q) { bind.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`); where.push("(name LIKE ?1 ESCAPE '\\' OR sku LIKE ?1 ESCAPE '\\' OR id LIKE ?1 ESCAPE '\\' OR category LIKE ?1 ESCAPE '\\')"); }
  const cat = (sp.get("category") || "").trim().toLowerCase().slice(0, 40);
  if (cat) { bind.push(cat); where.push(`category=?${bind.length}`); }
  const st = sp.get("stock");
  if (st === "out") where.push("stock_qty<=0");
  else if (st === "low") where.push("stock_qty>0 AND stock_qty<=low_stock_threshold");
  else if (st === "in") where.push("stock_qty>low_stock_threshold");
  const a = sp.get("active");
  if (a === "1" || a === "0") where.push(`active=${a}`);
  return { sql: where.length ? "WHERE " + where.join(" AND ") : "", bind };
}

async function listProducts(sp, env) {
  const { sql, bind } = productFilters(sp);
  const page = Math.max(1, parseInt(sp.get("page"), 10) || 1);
  const col = PSORTS[sp.get("sort")] || "updated_at";
  const dir = sp.get("dir") === "asc" ? "ASC" : "DESC";
  const total = (await env.DB.prepare(`SELECT count(*) c FROM products ${sql}`).bind(...bind).first()).c;
  const { results } = await env.DB.prepare(
    `SELECT ${PCOLS} FROM products ${sql} ORDER BY ${col} ${dir}, id LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`
  ).bind(...bind).all();
  return json({ products: results.map(pshape), page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total });
}

async function productSummary(env) {
  const s = await env.DB.prepare(
    `SELECT count(*) total, coalesce(sum(active),0) active,
            coalesce(sum(CASE WHEN stock_qty>0 AND stock_qty<=low_stock_threshold THEN 1 ELSE 0 END),0) low,
            coalesce(sum(CASE WHEN stock_qty<=0 THEN 1 ELSE 0 END),0) out FROM products`).first();
  const cats = await env.DB.prepare("SELECT DISTINCT category FROM products ORDER BY category").all();
  return json({ ...s, categories: cats.results.map((c) => c.category) });
}

async function getProduct(id, env) {
  const p = await env.DB.prepare(`SELECT ${PCOLS} FROM products WHERE id=?`).bind(id).first();
  if (!p) return null;
  const mv = await env.DB.prepare(
    "SELECT type,qty_change,prev_stock,new_stock,reason,reference,notes,admin,created_at FROM inventory_movements WHERE product_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50"
  ).bind(id).all();
  return { ...pshape(p), movements: mv.results, ...(await INTLADM.productIntl(env, id)) };
}

function sanitiseText(v, max) { return typeof v === "string" ? v.trim().slice(0, max) : ""; }

async function genSku(env, name) {
  const initials = (String(name).toUpperCase().match(/[A-Z0-9]+/g) || []).map((w) => w[0]).join("").slice(0, 4);
  const base = initials.length >= 2 ? initials : "PRD";
  for (let i = 0; i < 20; i++) {
    const sku = `${base}-${100 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900)}`;
    if (!(await env.DB.prepare("SELECT 1 FROM products WHERE lower(sku)=lower(?)").bind(sku).first())) return sku;
  }
  return `${base}-${Date.now().toString(36).toUpperCase()}`;
}

async function uniqueProductId(env, name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 56) || "product";
  for (let i = 1; i < 50; i++) {
    const id = i === 1 ? slug : `${slug}-${i}`;
    if (!(await env.DB.prepare("SELECT 1 FROM products WHERE id=?").bind(id).first())) return id;
  }
  return `${slug}-${crypto.randomUUID().slice(0, 8)}`;
}

async function createProduct(body, actor, env) {
  const b = { ...body };
  if (typeof b.sku !== "string" || !b.sku.trim()) b.sku = await genSku(env, typeof b.name === "string" ? b.name : ""); // SKU is optional: generated when blank
  const { f, errors } = validateProduct(b, false);
  preorderRule(f, {}, errors);
  const opening = intIn(b.opening_stock ?? 0, 0, 1_000_000);
  if (opening === null) errors.opening_stock = "Stock must be a whole number, 0 or more";
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted fields", fields: errors }, 400);
  if (await env.DB.prepare("SELECT 1 FROM products WHERE lower(sku)=lower(?)").bind(f.sku).first()) return json({ error: "SKU already exists", fields: { sku: "This SKU is already in use" } }, 409);
  const pid = await uniqueProductId(env, f.name);
  const thr = f.low_stock_threshold ?? 10;
  const stmts = [env.DB.prepare(
    `INSERT INTO products (id,sku,name,description,category,image_url,price_paise,mrp_paise,cost_paise,gst_rate,unit,stock_qty,low_stock_threshold,active,track_stock,preorder_enabled,preorder_message,preorder_dispatch,preorder_max,moq)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(pid, f.sku, f.name, f.description ?? "", f.category, f.image_url ?? null, f.price_paise, f.mrp_paise ?? null, f.cost_paise ?? null, f.gst_rate ?? 18, f.unit ?? "pc", opening, thr, f.active ?? 1, f.track_stock ?? 0, f.preorder_enabled ?? (f.track_stock ? 1 : 0), f.preorder_message ?? (f.track_stock ? PRE_MSG : null), f.preorder_dispatch ?? (f.track_stock ? PRE_DISPATCH : null), f.preorder_max ?? null, f.moq ?? null)];
  if (opening > 0) stmts.push(env.DB.prepare(
    "INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,admin,idempotency_key) VALUES (?,?,'opening',?,0,?,'Opening stock',?,?)"
  ).bind(crypto.randomUUID(), pid, opening, opening, actor, "opening"));
  stmts.push(env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_create',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id: pid, sku: f.sku })));
  try { await env.DB.batch(stmts); } catch { return json({ error: "SKU already exists", fields: { sku: "This SKU is already in use" } }, 409); }
  return json(await getProduct(pid, env), 201);
}

// Copy details into a new INACTIVE product with a fresh SKU and zero stock, so a half-finished copy can never be sold by accident.
async function duplicateProduct(id, actor, env) {
  const src = await env.DB.prepare(`SELECT ${PCOLS} FROM products WHERE id=?`).bind(id).first();
  if (!src) return fail(404, "Product not found");
  const name = `${src.name} (copy)`.slice(0, 120);
  const pid = await uniqueProductId(env, name), sku = await genSku(env, src.name);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO products (id,sku,name,description,category,image_url,price_paise,mrp_paise,cost_paise,gst_rate,all_inclusive,unit,stock_qty,low_stock_threshold,active,track_stock,built_in)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,0,0,0)`
      ).bind(pid, sku, name, src.description, src.category, src.image_url, src.price_paise, src.mrp_paise, src.cost_paise, src.gst_rate, src.all_inclusive, src.unit, src.low_stock_threshold),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_duplicate',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ from: id, id: pid })),
    ]);
  } catch { return fail(409, "Could not create the copy. Try again."); }
  return json(await getProduct(pid, env), 201);
}

// Safe delete: only products nothing refers to are removed. Anything with orders, pending checkouts or stock history is
// deactivated instead (never breaks history). Built-in catalogue products can only be deactivated.
async function deleteProduct(id, actor, env) {
  const p = await env.DB.prepare("SELECT id,sku,name,built_in FROM products WHERE id=?").bind(id).first();
  if (!p) return fail(404, "Product not found");
  if (p.built_in) return json({ error: "This product is part of the storefront catalogue. Deactivate it instead.", deactivate: true }, 409);
  const pattern = `%"id":"${id}"%`;
  const used = (await env.DB.prepare("SELECT 1 FROM orders WHERE items_json LIKE ? LIMIT 1").bind(pattern).first())
    || (await env.DB.prepare("SELECT 1 FROM checkout_intents WHERE items_json LIKE ? LIMIT 1").bind(pattern).first())
    || (await env.DB.prepare("SELECT 1 FROM inventory_movements WHERE product_id=? AND type<>'opening' LIMIT 1").bind(id).first());
  if (used) {
    await env.DB.batch([
      env.DB.prepare("UPDATE products SET active=0, updated_at=unixepoch() WHERE id=?").bind(id),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_deactivate',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id, via: "delete" })),
    ]);
    return json({ deleted: false, deactivated: true, message: "This product has orders or stock history, so it was deactivated instead of deleted." });
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM inventory_movements WHERE product_id=?").bind(id),
    env.DB.prepare("DELETE FROM products WHERE id=?").bind(id),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_delete',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id, sku: p.sku, name: p.name })),
  ]);
  return json({ deleted: true });
}

async function updateProduct(id, body, actor, env) {
  if ("stock_qty" in body || "stock" in body) return fail(400, "Stock can only be changed through a stock adjustment");
  const { f, errors } = validateProduct(body, true);
  const intlT = INTLADM.validateProductIntl(body, f, errors); // USD price, MOQ, lead time, tax treatment, quantity breaks (migration 0019)
  const cur = await env.DB.prepare(`SELECT ${PCOLS} FROM products WHERE id=?`).bind(id).first();
  const intlNow = cur ? (await INTLADM.productIntl(env, id)).intl : null;
  if (cur && !intlNow && Object.keys(f).some((k) => /^(price_usd_cents|intl_|weight_g|dims_mm)/.test(k)) || (cur && !intlNow && intlT.tiers)) errors.intl = "International fields need migration 0019 to be applied first";
  if (cur && intlNow && (f.intl_enabled === 1 || (f.intl_enabled === undefined && intlNow.intl_enabled)) && !(f.price_usd_cents !== undefined ? f.price_usd_cents : intlNow.price_usd_cents)) errors.price_usd = "Set a USD price before selling internationally";
  if (cur && intlNow) Object.assign(cur, { price_usd_cents: intlNow.price_usd_cents, intl_enabled: intlNow.intl_enabled ? 1 : 0, intl_moq: intlNow.intl_moq, intl_lead_days: intlNow.intl_lead_days, intl_custom_quote: intlNow.intl_custom_quote ? 1 : 0, weight_g: intlNow.weight_g, dims_mm: intlNow.dims_mm, intl_tax_treatment: intlNow.intl_tax_treatment });
  if (cur && ("loyalty_eligible" in f || "loyalty_max_pct" in f)) Object.assign(cur, await env.DB.prepare("SELECT loyalty_eligible,loyalty_max_pct FROM products WHERE id=?").bind(id).first());
  if (cur && "points_eligible" in f) Object.assign(cur, await env.DB.prepare("SELECT points_eligible FROM products WHERE id=?").bind(id).first());
  if (cur) preorderRule(f, cur, errors);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted fields", fields: errors }, 400);
  if (!cur) return fail(404, "Product not found");
  if (f.sku && f.sku.toLowerCase() !== cur.sku.toLowerCase() && await env.DB.prepare("SELECT 1 FROM products WHERE lower(sku)=lower(?) AND id<>?").bind(f.sku, id).first())
    return json({ error: "SKU already exists", fields: { sku: "This SKU is already in use" } }, 409);
  const mrp = f.mrp_paise !== undefined ? f.mrp_paise : cur.mrp_paise, price = f.price_paise ?? cur.price_paise;
  if (mrp !== null && mrp < price) return json({ error: "MRP cannot be lower than the selling price", fields: { mrp: "MRP cannot be lower than the selling price" } }, 400);
  const keys = Object.keys(f);
  if (!keys.length && !intlT.tiers) return json(await getProduct(id, env));
  const changed = {};
  for (const k of keys) if (f[k] !== cur[k]) changed[k] = { from: cur[k], to: f[k] };
  // Column names come from the fixed validateProduct whitelist above, never from request input.
  const setSql = keys.map((k) => `${k}=?`).join(",");
  const stmts = keys.length ? [
    env.DB.prepare(`UPDATE products SET ${setSql}, updated_at=unixepoch() WHERE id=?`).bind(...keys.map((k) => f[k]), id),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_update',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id, changed })),
  ] : [];
  if (intlT.tiers) stmts.push(env.DB.prepare("DELETE FROM product_intl_tiers WHERE product_id=?").bind(id),
    ...intlT.tiers.map((t) => env.DB.prepare("INSERT INTO product_intl_tiers (product_id,min_qty,unit_cents) VALUES (?,?,?)").bind(id, t.min_qty, t.unit_cents)),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'product_intl_tiers',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id, tiers: intlT.tiers })));
  try { await env.DB.batch(stmts); } catch { return json({ error: "SKU already exists", fields: { sku: "This SKU is already in use" } }, 409); }
  return json(await getProduct(id, env));
}

// ── Bulk price change ────────────────────────────────────────────────
// Adjusts ONLY products.price_paise (the ex-GST selling price). MRP, cost, stock, member % and everything else are untouched. Member
// pricing is a percentage taken off this price at checkout, so it follows the new price automatically (nothing compounds), and past
// orders keep the amounts they were created with. Preview and apply share planBulk(); apply refuses a stale preview, writes in one
// atomic batch, and one audit_log row (id = the client's operation id) makes a repeated submit impossible.
function parseBulk(b) {
  const errors = {};
  const direction = b && (b.direction === "increase" || b.direction === "decrease") ? b.direction : null;
  if (!direction) errors.direction = "Choose increase or decrease";
  const n = b && typeof b.percent === "string" && b.percent.trim() !== "" ? Number(b.percent) : b && b.percent;
  let bp = null; // percentage in basis points (1% = 100): integer maths, no floating-point drift
  if (typeof n === "number" && Number.isFinite(n) && n > 0 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6) bp = Math.round(n * 100);
  if (bp === null) errors.percent = "Enter a percentage above 0 with at most 2 decimals";
  else if (direction === "increase" && bp > 10000) errors.percent = "An increase can be at most 100%";
  else if (direction === "decrease" && bp > 9999) errors.percent = "A decrease must be less than 100%";
  const scope = b && b.scope === "active" ? "active" : "all";
  return { errors, direction, bp, scope };
}

async function bulkRows(env, scope) {
  const { results } = await env.DB.prepare(
    `SELECT id,sku,name,price_paise,mrp_paise,cost_paise,active FROM products ${scope === "active" ? "WHERE active=1" : ""} ORDER BY name COLLATE NOCASE, id`).all();
  return results;
}

function planBulk(rows, direction, bp) {
  const factor = 10000 + (direction === "increase" ? bp : -bp), changes = [], skipped = [];
  for (const r of rows) {
    const from = r.price_paise, to = Math.floor((from * factor + 5000) / 10000); // round half up to the paisa
    const base = { id: r.id, sku: r.sku, name: r.name, from };
    if (from <= 0) skipped.push({ ...base, reason: "Price is ₹0, so there is nothing to adjust" });
    else if (to < 1) skipped.push({ ...base, reason: "The new price would be ₹0" });
    else if (to === from) skipped.push({ ...base, reason: "No change after rounding to the paisa" });
    else if (r.mrp_paise !== null && r.mrp_paise !== undefined && to > r.mrp_paise) skipped.push({ ...base, reason: `The new price would exceed the MRP (₹${(r.mrp_paise / 100).toFixed(2)}). Raise the MRP first` });
    else changes.push({ ...base, to, diff: to - from, below_cost: r.cost_paise !== null && r.cost_paise !== undefined && to < r.cost_paise });
  }
  return { changes, skipped };
}

async function bulkVersion(rows, direction, bp, scope) {
  return sha256(JSON.stringify([direction, bp, scope, rows.map((r) => [r.id, r.price_paise, r.mrp_paise, r.active])]));
}

async function previewBulkPrice(body, env) {
  const { errors, direction, bp, scope } = parseBulk(body);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted values", fields: errors }, 400);
  const rows = await bulkRows(env, scope), plan = planBulk(rows, direction, bp);
  return json({ direction, percent: bp / 100, scope, total_products: rows.length, count: plan.changes.length, changes: plan.changes, skipped: plan.skipped, version: await bulkVersion(rows, direction, bp, scope) });
}

async function applyBulkPrice(body, actor, env) {
  const { errors, direction, bp, scope } = parseBulk(body);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted values", fields: errors }, 400);
  if (body.confirm !== true) return fail(400, "Please confirm the update");
  const opId = typeof body.op_id === "string" && /^[0-9a-f-]{36}$/i.test(body.op_id) ? body.op_id.toLowerCase() : null;
  if (!opId) return fail(400, "Missing operation id");
  if (await env.DB.prepare("SELECT 1 x FROM audit_log WHERE id=?").bind(opId).first()) return fail(409, "This update was already applied");
  const rows = await bulkRows(env, scope);
  if (body.version !== await bulkVersion(rows, direction, bp, scope)) return fail(409, "Prices changed since you previewed. Preview again and review the new numbers.");
  const { changes, skipped } = planBulk(rows, direction, bp);
  if (!changes.length) return fail(400, "No prices would change");
  const map = JSON.stringify(Object.fromEntries(changes.map((c) => [c.id, { f: c.from, t: c.to }])));
  const detail = JSON.stringify({ direction, percent: bp / 100, scope, count: changes.length, skipped: skipped.length, changes: changes.map((c) => ({ id: c.id, from: c.from, to: c.to })) });
  try {
    const out = await env.DB.batch([
      // Guard + audit in one row: if ANY product's price is no longer what the preview showed, actor becomes NULL (NOT NULL), the
      // whole batch rolls back and nothing is written. The same row's primary key (op id) rejects a second submit.
      env.DB.prepare(`INSERT INTO audit_log (id,actor,action,detail) VALUES (?1, CASE WHEN (SELECT count(*) FROM products WHERE json_extract(?3, '$."' || id || '".f') = price_paise) = ?4 THEN ?2 ELSE NULL END, 'bulk_price', ?5)`)
        .bind(opId, actor, map, changes.length, detail),
      env.DB.prepare(`UPDATE products SET price_paise = json_extract(?1, '$."' || id || '".t'), updated_at = unixepoch() WHERE json_extract(?1, '$."' || id || '".f') = price_paise`).bind(map),
    ]);
    if (out[1].meta.changes !== changes.length) throw new Error("unexpected row count");
  } catch (e) {
    if (await env.DB.prepare("SELECT 1 x FROM audit_log WHERE id=?").bind(opId).first()) return fail(409, "This update was already applied");
    return fail(409, "Nothing was updated (a price may have changed, or the database was unavailable). Preview again and retry.");
  }
  return json({ ok: true, updated: changes.length, skipped: skipped.length, op_id: opId });
}

// Stock movements. In/out are relative (safe under concurrency); "set" is optimistic: it only applies if the
// stock is still what the admin saw. Update + movement row are one atomic batch; negative stock is impossible.
async function adjustStock(id, body, actor, env) {
  const type = body.type;
  if (!["in", "out", "set"].includes(type)) return fail(400, "Invalid adjustment type");
  const qty = intIn(body.quantity, type === "set" ? 0 : 1, 1_000_000);
  if (qty === null) return json({ error: type === "set" ? "Actual stock must be a whole number, 0 or more" : "Quantity must be a whole number of at least 1", fields: { quantity: "Invalid quantity" } }, 400);
  const reason = sanitiseText(body.reason, 200);
  if (reason.length < 3) return json({ error: "A reason is required", fields: { reason: "Enter a reason (at least 3 characters)" } }, 400);
  const reference = sanitiseText(body.reference, 100) || null, notes = sanitiseText(body.notes, 500) || null;
  const key = typeof body.idempotency_key === "string" && body.idempotency_key ? body.idempotency_key.slice(0, 64) : "";
  if (!key) return fail(400, "Missing idempotency key");
  const cur = await env.DB.prepare("SELECT stock_qty FROM products WHERE id=?").bind(id).first();
  if (!cur) return fail(404, "Product not found");

  let batch;
  if (type === "set") {
    const expected = intIn(body.expected_stock, 0, 1_000_000);
    if (expected === null) return fail(400, "Missing current stock");
    if (expected !== cur.stock_qty) return fail(409, `Stock changed to ${cur.stock_qty}. Review and try again.`);
    batch = [
      env.DB.prepare("UPDATE products SET stock_qty=?1, updated_at=unixepoch() WHERE id=?2 AND stock_qty=?3").bind(qty, id, expected),
      env.DB.prepare(`INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,reference,notes,admin,idempotency_key)
                      SELECT ?1,?2,'set',?3-?4,?4,?3,?5,?6,?7,?8,?9 WHERE changes()=1`)
        .bind(crypto.randomUUID(), id, qty, expected, reason, reference, notes, actor, key),
    ];
  } else {
    const delta = type === "in" ? qty : -qty;
    batch = [
      env.DB.prepare("UPDATE products SET stock_qty=stock_qty+?1, updated_at=unixepoch() WHERE id=?2 AND stock_qty+?1>=0").bind(delta, id),
      env.DB.prepare(`INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,reference,notes,admin,idempotency_key)
                      SELECT ?1,?2,?3,?4,stock_qty-?4,stock_qty,?5,?6,?7,?8,?9 FROM products WHERE id=?2 AND changes()=1`)
        .bind(crypto.randomUUID(), id, type, delta, reason, reference, notes, actor, key),
    ];
  }
  let res;
  try { res = await env.DB.batch(batch); } catch { return fail(409, "This adjustment was already recorded"); }
  if (res[0].meta.changes !== 1) {
    const now_ = await env.DB.prepare("SELECT stock_qty FROM products WHERE id=?").bind(id).first();
    return fail(409, type === "out" ? `Cannot remove ${qty}: only ${now_.stock_qty} in stock` : `Stock changed to ${now_.stock_qty}. Review and try again.`);
  }
  return json(await getProduct(id, env));
}

async function setActive(id, body, actor, env) {
  if (typeof body.active !== "boolean") return fail(400, "active must be true or false");
  const r = await env.DB.batch([
    env.DB.prepare("UPDATE products SET active=?, updated_at=unixepoch() WHERE id=?").bind(body.active ? 1 : 0, id),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) SELECT ?,?,?,? WHERE changes()=1")
      .bind(crypto.randomUUID(), actor, body.active ? "product_activate" : "product_deactivate", JSON.stringify({ id })),
  ]);
  if (r[0].meta.changes !== 1) return fail(404, "Product not found");
  return json(await getProduct(id, env));
}

// ── Pricing & membership ──────────────────────────────────────────────
// One page owns member pricing: plan settings (membership_config), per-product member % (products.member_discount_pct),
// guardrails, a preview priced by the SAME engine checkout uses, and an explicit publish. Nothing changes live prices until
// publish, which re-validates everything server-side, refuses stale drafts, and records the change in audit_log.
const SETTING_KEYS = ["fee_paise", "duration_days", "discounts_live", "max_total_discount_pct", "min_margin_pct",
  "business_timezone", "business_days", "business_holidays", "business_cutoff", "dispatch_days_standard", "dispatch_days_member"];
const DISPATCH_KEYS = ["business_timezone", "business_days", "business_holidays", "business_cutoff", "dispatch_days_standard", "dispatch_days_member"];

// Validates the admin's working-day calendar draft into membership_config values, a field at a time, with precise errors.
function applyDispatchDraft(cfg, errors, raw) {
  if (typeof raw !== "object" || raw === null) { errors.dispatch = "Invalid"; return; }
  if (raw.timezone !== undefined) { const tz = String(raw.timezone).trim(); let ok = !!tz; try { if (ok) new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(0)); } catch { ok = false; } if (!ok) errors.business_timezone = "Enter a valid time zone, e.g. Asia/Kolkata"; else cfg.business_timezone = tz; }
  if (raw.days !== undefined) { const list = String(raw.days).split(",").map((x) => parseInt(x, 10)).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6); if (!list.length) errors.business_days = "Pick at least one working day"; else cfg.business_days = [...new Set(list)].sort().join(","); }
  if (raw.holidays !== undefined) { const list = String(raw.holidays).split(",").map((s) => s.trim()).filter(Boolean); if (list.some((s) => !/^\d{4}-\d{2}-\d{2}$/.test(s))) errors.business_holidays = "Dates must be YYYY-MM-DD, comma-separated"; else cfg.business_holidays = list.join(","); }
  if (raw.cutoff !== undefined) { const c = String(raw.cutoff).match(/^([01]?\d|2[0-3]):([0-5]\d)$/); if (!c) errors.business_cutoff = "Use HH:MM (24-hour)"; else cfg.business_cutoff = `${c[1].padStart(2, "0")}:${c[2]}`; }
  if (raw.standard_days !== undefined) { const v = intIn(raw.standard_days, 0, 60); if (v === null) errors.dispatch_days_standard = "0–60 working days"; else cfg.dispatch_days_standard = String(v); }
  if (raw.member_days !== undefined) { const v = intIn(raw.member_days, 0, 60); if (v === null) errors.dispatch_days_member = "0–60 working days"; else cfg.dispatch_days_member = String(v); }
}

async function pricingState(env) {
  const cfg = Object.fromEntries((await env.DB.prepare("SELECT key,value FROM membership_config").all()).results.map((r) => [r.key, r.value]));
  const { results: rows } = await env.DB.prepare("SELECT id,sku,name,category,price_paise,cost_paise,member_discount_pct,active,all_inclusive,moq FROM products ORDER BY name").all();
  const version = await sha256(JSON.stringify([SETTING_KEYS.map((k) => cfg[k] ?? null), rows.map((r) => [r.id, r.member_discount_pct, r.price_paise, r.cost_paise])]));
  return { cfg, rows, version };
}

// Typed draft: {settings: {fee, duration_days, live, max_total_discount_pct, min_margin_pct}, products: {id: pct}} -> errors + merged state.
function applyDraft(state, draft) {
  const errors = {}, cfg = { ...state.cfg }, d = draft && typeof draft === "object" ? draft : {};
  const s = d.settings && typeof d.settings === "object" ? d.settings : {};
  const pct2 = (v) => { const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v; return typeof n === "number" && Number.isFinite(n) && Math.abs(Math.round(n * 100) - n * 100) < 1e-6 ? n : null; };
  if (s.fee !== undefined) { const p = rupeesToPaise(s.fee); if (p === null || p < 100 || p > 10_000_000) errors.fee = "Fee must be between ₹1 and ₹1,00,000"; else cfg.fee_paise = String(p); }
  if (s.duration_days !== undefined) { const v = intIn(s.duration_days, 1, 1095); if (v === null) errors.duration_days = "Duration must be 1–1095 days"; else cfg.duration_days = String(v); }
  if (s.live !== undefined) { if (typeof s.live !== "boolean") errors.live = "Invalid"; else cfg.discounts_live = s.live ? "1" : "0"; }
  if (s.max_total_discount_pct !== undefined) { const v = pct2(s.max_total_discount_pct); if (v === null || v < 0 || v > 90) errors.max_total_discount_pct = "Cap must be 0–90%"; else cfg.max_total_discount_pct = String(v); }
  if (s.min_margin_pct !== undefined) { const v = pct2(s.min_margin_pct); if (v === null || v < 0 || v > 90) errors.min_margin_pct = "Minimum margin must be 0–90%"; else cfg.min_margin_pct = String(v); }
  if (s.dispatch !== undefined) applyDispatchDraft(cfg, errors, s.dispatch);
  const byId = Object.fromEntries(state.rows.map((r) => [r.id, r]));
  const rows = state.rows.map((r) => ({ ...r }));
  const changedProducts = {};
  const pp = d.products && typeof d.products === "object" ? d.products : {};
  for (const [id, raw] of Object.entries(pp).slice(0, 500)) {
    if (!byId[id]) { errors["p:" + id] = "Unknown product"; continue; }
    const v = pct2(raw);
    if (v === null || v < 0 || v > PRICING.MAX_MEMBER_PCT) { errors["p:" + id] = `Member discount must be 0–${PRICING.MAX_MEMBER_PCT}% (max 2 decimals)`; continue; }
    if (v !== Number(byId[id].member_discount_pct)) { changedProducts[id] = { from: Number(byId[id].member_discount_pct), to: v }; rows.find((r) => r.id === id).member_discount_pct = v; }
  }
  const changedSettings = {};
  for (const k of SETTING_KEYS) if ((cfg[k] ?? null) !== (state.cfg[k] ?? null)) changedSettings[k] = { from: state.cfg[k] ?? null, to: cfg[k] };
  return { errors, cfg, rows, changedSettings, changedProducts };
}

// Everything the admin needs to judge a (draft) configuration: per-product member prices at every bulk tier, warnings, economics.
async function evaluate(env, merged) {
  const settings = PRICING.settingsFrom(merged.cfg);
  const dcfg = DISPATCH.fromCfg(merged.cfg); // the working-day calendar + targets, same engine the promises use
  const products = merged.rows.map((r) => {
    const structure = PRICING.PRODUCTS[r.id];
    return { ...r, member_discount_pct: Number(r.member_discount_pct), active: !!r.active, sellable: !!structure, fixed: !!(structure && structure.fixed), ...PRICING.memberPriceReport(structure, r, settings) };
  });
  const eligible = products.filter((p) => p.active && p.sellable && !p.fixed && p.member_discount_pct > 0);
  const warnings = [], blockers = [];
  if (settings.live && !eligible.length) blockers.push("Member pricing is switched on but no active product has a member discount. Members would pay for nothing.");
  if (eligible.length && !eligible.some((p) => p.cost_paise != null)) warnings.push("No eligible product has a cost price, so only the combined-discount cap protects margins. Add cost prices in Products to enable the minimum-margin check.");
  if (settings.durationDays !== 365) warnings.push(`Length is ${settings.durationDays} days, but the membership page says "12 months". Update the page copy before publishing.`);
  const ignored = products.filter((p) => !p.sellable && p.member_discount_pct > 0);
  if (ignored.length) warnings.push(`${ignored.map((p) => p.name).join(", ")}: not in the checkout catalogue, so the member discount has no effect.`);
  if (dcfg.memberDays > dcfg.standardDays) warnings.push(`The membership build time (${dcfg.memberDays} working days) is not shorter than the standard one (${dcfg.standardDays}), so membership gives no priority.`);
  // Customer economics: eligible spend (incl. GST) a member needs per year before the fee pays for itself, at regular quantities.
  const pcts = eligible.map((p) => p.tiers[0].memberPct).filter((x) => x > 0).sort((a, b) => a - b);
  const fee = settings.feePaise / 100;
  const breakEven = (pct) => (pct > 0 ? Math.round(fee / (pct / 100)) : null);
  const now_ = now();
  const m = await env.DB.prepare(`SELECT coalesce(sum(CASE WHEN status='active' AND expires_at>?1 THEN 1 ELSE 0 END),0) active,
      coalesce(sum(CASE WHEN status='active' AND expires_at>?1 AND expires_at<=?1+2592000 THEN 1 ELSE 0 END),0) expiring,
      count(*) total, coalesce(sum(price_paid),0) revenue_paise FROM memberships`).bind(now_).first();
  return {
    settings: { fee_paise: settings.feePaise, duration_days: settings.durationDays, live: settings.live, max_total_discount_pct: settings.maxTotalPct, min_margin_pct: settings.minMarginPct,
      dispatch: { timezone: dcfg.timezone, days: dcfg.weekdays.join(","), holidays: [...dcfg.holidays].sort().join(","), cutoff: `${String(Math.floor(dcfg.cutoffMin / 60)).padStart(2, "0")}:${String(dcfg.cutoffMin % 60).padStart(2, "0")}`,
        standard_days: dcfg.standardDays, member_days: dcfg.memberDays,
        standard_date: DISPATCH.promisedDispatch(Date.now(), dcfg.standardDays, dcfg).date, member_date: DISPATCH.promisedDispatch(Date.now(), dcfg.memberDays, dcfg).date } },
    products, warnings, blockers, bulk_tiers: PRICING.BULK_TIERS.map((t) => ({ min_pieces: t.min, pct: t.pct })).reverse(),
    economics: {
      fee_inr: fee, fee_ex_gst_inr: Math.round(fee / 1.18 * 100) / 100, eligible_products: eligible.length,
      min_member_pct: pcts[0] ?? null, max_member_pct: pcts[pcts.length - 1] ?? null,
      break_even_spend_min_inr: breakEven(pcts[pcts.length - 1]), break_even_spend_max_inr: breakEven(pcts[0]),
    },
    members: m,
  };
}

async function getPricing(env) {
  const state = await pricingState(env);
  const ev = await evaluate(env, { cfg: state.cfg, rows: state.rows });
  const { results: history } = await env.DB.prepare(
    `SELECT actor,action,detail,created_at FROM audit_log WHERE action IN ('pricing_publish','bulk_price') OR (action IN ('product_update','product_create') AND detail LIKE '%price_paise%')
     ORDER BY created_at DESC, rowid DESC LIMIT 30`).all();
  return json({ ...ev, version: state.version, history: history.map((h) => ({ ...h, detail: JSON.parse(h.detail || "{}") })) });
}

// Prices a sample basket for a guest and a member under the DRAFT configuration (nothing is saved).
async function previewPricing(body, env) {
  const state = await pricingState(env);
  const merged = applyDraft(state, body.draft);
  if (Object.keys(merged.errors).length) return json({ error: "Please fix the highlighted values", fields: merged.errors }, 400);
  const ev = await evaluate(env, merged);
  let basket = null;
  if (Array.isArray(body.items) && body.items.length) {
    const items = body.items.slice(0, 30).map((i) => ({ id: String(i && i.id).slice(0, 64), qty: Number(i && i.qty) }));
    const live = Object.fromEntries(merged.rows.map((r) => [r.id, r]));
    const inactive = items.find((i) => live[i.id] && !live[i.id].active);
    const state_ = typeof body.state === "string" ? body.state.slice(0, 50) : "";
    const settings = PRICING.settingsFrom(merged.cfg);
    const guest = PRICING.priceCart(items, { products: PRICING.PRODUCTS, live, state: state_, member: false, settings });
    const member = PRICING.priceCart(items, { products: PRICING.PRODUCTS, live, state: state_, member: true, settings });
    if (!guest) return json({ error: "Check the basket: every product must be in the checkout catalogue and meet its minimum quantity (10, or 1 for the kit and UHF packs)." }, 400);
    basket = { guest, member, member_pricing_live: settings.live, note: inactive ? `${live[inactive.id].name} is inactive, so checkout would refuse this basket.` : null };
  }
  return json({ ...ev, basket, changes: { settings: merged.changedSettings, products: merged.changedProducts } });
}

async function publishPricing(body, actor, env) {
  const state = await pricingState(env);
  if (body.version !== state.version) return fail(409, "Prices or settings changed since you opened this page (possibly in Products). Reload and review again.");
  const merged = applyDraft(state, body.draft);
  if (Object.keys(merged.errors).length) return json({ error: "Please fix the highlighted values", fields: merged.errors }, 400);
  const nS = Object.keys(merged.changedSettings).length, nP = Object.keys(merged.changedProducts).length;
  if (!nS && !nP) return fail(400, "Nothing to publish");
  const ev = await evaluate(env, merged);
  if (ev.blockers.length) return json({ error: ev.blockers[0], blockers: ev.blockers }, 409);
  if (body.confirm !== true) return fail(400, "Please confirm publication");
  const stmts = [];
  for (const [k, c] of Object.entries(merged.changedSettings))
    stmts.push(env.DB.prepare("INSERT INTO membership_config (key,value,updated_at) VALUES (?1,?2,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=?2, updated_at=unixepoch()").bind(k, c.to));
  for (const [id, c] of Object.entries(merged.changedProducts))
    stmts.push(env.DB.prepare("UPDATE products SET member_discount_pct=?, updated_at=unixepoch() WHERE id=?").bind(c.to, id));
  stmts.push(env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'pricing_publish',?)")
    .bind(crypto.randomUUID(), actor, JSON.stringify({ settings: merged.changedSettings, products: merged.changedProducts, warnings: ev.warnings })));
  await env.DB.batch(stmts);
  return getPricing(env);
}

async function listMemberships(sp, env) {
  const filter = sp.get("status");
  const where = filter === "active" ? "WHERE m.status='active' AND m.expires_at>?1" : filter === "expired" ? "WHERE NOT (m.status='active' AND m.expires_at>?1)" : "WHERE ?1=?1";
  const { results } = await env.DB.prepare(
    `SELECT m.id,u.email,u.name,m.status,m.purchased_at,m.expires_at,m.price_paid,m.payment_id,
            (SELECT count(*) FROM orders o WHERE o.user_id=m.user_id AND o.created_at>=m.purchased_at) orders_since
     FROM memberships m LEFT JOIN users u ON u.id=m.user_id ${where} ORDER BY m.purchased_at DESC LIMIT 200`).bind(now()).all();
  return json({ memberships: results.map((r) => ({ ...r, active: r.status === "active" && r.expires_at > now() })) });
}

// ── Rewards: spending tiers, customers, refunds, adjustments ──────────────────
// Spend is derived from orders (see functions/lib/loyalty.js). Cancelling/returning an order drops it from spend automatically; a refund
// reduces it in proportion; a manual correction is a signed, reasoned, audited delta, never an overwrite. Prices use the freshly
// derived tier, so tier history (loyalty_tier_log) is a record, not an input.
// Points follow the order: earned when it is delivered (or paid, per setting), reversed with refunds, cancellations and returns.
// Reconciliation is idempotent, so calling it after any change is always safe; a failure never blocks the admin action.
async function pointsSyncFor(env, orderId) {
  try { await POINTS.reconcileOrder(env.DB, orderId); } catch (e) { console.error("points sync failed:", e && e.message); }
}
async function tierSyncFor(env, orderId, reason) {
  try {
    const o = await env.DB.prepare("SELECT user_id FROM orders WHERE id=?").bind(orderId).first();
    if (o && o.user_id) await LOYALTY.syncTier(env.DB, o.user_id, reason);
  } catch (e) { console.error("tier sync failed:", e && e.message); }
}

const REWARD_KEYS = ["loyalty_live", "loyalty_combine"];
async function rewardsState(env) {
  const [cfg, tiers, flags] = await Promise.all([
    env.DB.prepare("SELECT key,value FROM membership_config").all(),
    env.DB.prepare("SELECT id,name,min_spend_paise,discount_pct,points_per_100,sort_order,active,perks FROM loyalty_tiers ORDER BY min_spend_paise, sort_order").all(),
    env.DB.prepare("SELECT id,sku,name,category,active,price_paise,cost_paise,loyalty_eligible,loyalty_max_pct FROM products ORDER BY name").all(),
  ]);
  const c = Object.fromEntries(cfg.results.map((r) => [r.key, r.value]));
  const settings = { live: c.loyalty_live === "1", combine: c.loyalty_combine === "stack" ? "stack" : "best_of", max_total_discount_pct: Number(c.max_total_discount_pct) || 30 };
  const version = await sha256(JSON.stringify([settings, tiers.results, flags.results.map((p) => [p.id, p.loyalty_eligible, p.loyalty_max_pct])]));
  return { settings, tiers: tiers.results.map((t) => ({ ...t, active: !!t.active })), products: flags.results.map((p) => ({ ...p, loyalty_eligible: !!p.loyalty_eligible, loyalty_max_pct: p.loyalty_max_pct })), version };
}

async function getRewards(env) {
  const st = await rewardsState(env);
  const { results: counts } = await env.DB.prepare("SELECT coalesce(loyalty_tier_id,'(not yet recorded)') t, count(*) n FROM users GROUP BY 1").all();
  const { results: history } = await env.DB.prepare("SELECT actor,action,detail,created_at FROM audit_log WHERE action IN ('rewards_settings','rewards_adjust','order_refund','campaign_save') ORDER BY created_at DESC, rowid DESC LIMIT 30").all();
  return json({ ...st, customers_by_tier: counts, history: history.map((h) => ({ ...h, detail: (() => { try { return JSON.parse(h.detail); } catch { return {}; } })() })) });
}

// Settings + tiers in one validated, atomic, audited save. Tiers are never deleted (orders reference them): leaving one out deactivates it.
async function saveRewards(body, actor, env) {
  const st = await rewardsState(env);
  if (body.version !== st.version) return fail(409, "Rewards settings changed since you opened this page. Reload and review again.");
  const bs = body.settings && typeof body.settings === "object" ? body.settings : {};
  const settings = { ...st.settings };
  if (bs.live !== undefined) { if (typeof bs.live !== "boolean") return fail(400, "Invalid on/off value"); settings.live = bs.live; }
  if (bs.combine !== undefined) { if (!["best_of", "stack"].includes(bs.combine)) return fail(400, "Combine rule must be best_of or stack"); settings.combine = bs.combine; }
  const { errors, tiers } = LOYALTY.validateTiers(body.tiers);
  if (errors.length) return json({ error: errors[0], errors }, 400);
  const incoming = new Set(tiers.map((t) => t.id));
  const stmts = [];
  for (const t of tiers) stmts.push(env.DB.prepare(`INSERT INTO loyalty_tiers (id,name,min_spend_paise,discount_pct,points_per_100,sort_order,active,perks,updated_at) VALUES (?1,?2,?3,?4,?8,?5,?6,?7,unixepoch())
      ON CONFLICT(id) DO UPDATE SET name=?2,min_spend_paise=?3,discount_pct=?4,points_per_100=?8,sort_order=?5,active=?6,perks=?7,updated_at=unixepoch()`).bind(t.id, t.name, t.min_spend_paise, t.discount_pct, t.sort_order, t.active, t.perks, t.points_per_100));
  for (const old of st.tiers) if (!incoming.has(old.id) && old.active) stmts.push(env.DB.prepare("UPDATE loyalty_tiers SET active=0, updated_at=unixepoch() WHERE id=?").bind(old.id));
  for (const [k, v] of [["loyalty_live", settings.live ? "1" : "0"], ["loyalty_combine", settings.combine]])
    stmts.push(env.DB.prepare("INSERT INTO membership_config (key,value,updated_at) VALUES (?1,?2,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=?2, updated_at=unixepoch()").bind(k, v));
  stmts.push(env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'rewards_settings',?)").bind(crypto.randomUUID(), actor,
    JSON.stringify({ settings: { from: st.settings, to: settings }, tiers: { from: st.tiers.map((t) => [t.id, t.name, t.min_spend_paise, t.discount_pct, t.points_per_100, t.active]), to: tiers.map((t) => [t.id, t.name, t.min_spend_paise, t.discount_pct, t.points_per_100, !!t.active]) } })));
  await env.DB.batch(stmts);
  return getRewards(env);
}

// Customers: search + standing. Spend uses the same derivation as the storefront (one query for the page).
async function listCustomers(sp, env) {
  const q = (sp.get("q") || "").trim().slice(0, 80), page = Math.max(parseInt(sp.get("page"), 10) || 1, 1);
  const like = q ? `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%` : "%";
  const [tiers, rows] = await Promise.all([LOYALTY.loadTiers(env.DB), env.DB.prepare(
    `SELECT u.id,u.email,u.name,u.phone,u.created_at,
       (SELECT count(*) FROM orders o WHERE o.user_id=u.id) orders,
       coalesce((SELECT sum(o.qualifying_paise * (o.paid_paise - min(o.refunded_paise, o.paid_paise)) / o.paid_paise) FROM orders o
                 WHERE o.user_id=u.id AND o.payment_status='paid' AND o.paid_paise>0 AND o.status NOT IN ('cancelled','returned')),0)
       + coalesce((SELECT sum(a.delta_paise) FROM loyalty_adjustments a WHERE a.user_id=u.id),0) AS spend
     FROM users u WHERE u.email LIKE ?1 ESCAPE '\\' OR coalesce(u.name,'') LIKE ?1 ESCAPE '\\' OR coalesce(u.phone,'') LIKE ?1 ESCAPE '\\'
     ORDER BY u.created_at DESC, u.rowid DESC LIMIT 26 OFFSET ?2`).bind(like, (page - 1) * 25).all()]);
  const more = rows.results.length > 25;
  return json({ page, more, customers: rows.results.slice(0, 25).map((r) => { const spend = Math.max(0, Math.round(r.spend)); const t = LOYALTY.tierFor(spend, tiers); return { id: r.id, email: r.email, name: r.name, phone: r.phone, orders: r.orders, spend_paise: spend, tier: t ? t.id : null, tier_name: t ? t.name : null }; }) });
}

async function getCustomer(id, env) {
  const u = await env.DB.prepare("SELECT id,email,name,phone,gstin,created_at,loyalty_tier_id FROM users WHERE id=?").bind(id).first();
  if (!u) return fail(404, "Customer not found");
  const [ctx, orders, adj, log, sav] = await Promise.all([
    LOYALTY.loyaltyContext(env.DB, id, { loyaltyLive: true }),
    env.DB.prepare("SELECT id,txn_id,created_at,status,payment_status,total,paid_paise,refunded_paise,qualifying_paise,shipping_paise,discount_paise,loyalty_tier FROM orders WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100").bind(id).all(),
    env.DB.prepare("SELECT delta_paise,reason,actor,spend_before,spend_after,created_at FROM loyalty_adjustments WHERE user_id=? ORDER BY created_at DESC, rowid DESC").bind(id).all(),
    env.DB.prepare("SELECT from_tier,to_tier,spend_paise,reason,created_at FROM loyalty_tier_log WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50").bind(id).all(),
    env.DB.prepare("SELECT coalesce(sum(discount_paise),0) s FROM orders WHERE user_id=? AND payment_status='paid' AND status NOT IN ('cancelled','returned')").bind(id).first(),
  ]);
  const counts = (o) => o.payment_status === "paid" && o.paid_paise > 0 && !["cancelled", "returned"].includes(o.status);
  return json({ customer: u, tier: ctx.tier, next: ctx.next, remaining_paise: ctx.remaining, spend_paise: ctx.spend, savings_paise: Number(sav.s) || 0,
    orders: orders.results.map((o) => ({ ...o, counts: counts(o), effective_paise: counts(o) ? Math.round(o.qualifying_paise * (o.paid_paise - Math.min(o.refunded_paise, o.paid_paise)) / o.paid_paise) : 0 })),
    adjustments: adj.results, tier_history: log.results });
}

async function adjustSpend(id, body, actor, env) {
  const u = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(id).first();
  if (!u) return fail(404, "Customer not found");
  const delta = rupeesToPaise(typeof body.delta_rupees === "string" || typeof body.delta_rupees === "number" ? String(body.delta_rupees).replace(/^-/, "") : "");
  const negative = typeof body.delta_rupees !== "undefined" && String(body.delta_rupees).trim().startsWith("-");
  const reason = sanitiseText(body.reason, 200), key = typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 64) : "";
  if (delta === null || delta === 0) return json({ error: "Enter a non-zero amount in rupees (max 2 decimals)", fields: { delta_rupees: "Enter an amount" } }, 400);
  if (delta > 10_000_000) return json({ error: "A single adjustment can be at most ₹1,00,000", fields: { delta_rupees: "Too large" } }, 400);
  if (reason.length < 8) return json({ error: "Explain the correction (at least 8 characters)", fields: { reason: "Reason required" } }, 400);
  if (key.length < 8) return fail(400, "Missing operation key");
  if (body.confirm !== true) return fail(400, "Please confirm the adjustment");
  const signed = negative ? -delta : delta;
  const before = await LOYALTY.spendOf(env.DB, id);
  if (before + signed < 0) return fail(409, `Spend cannot go below ₹0 (currently ₹${(before / 100).toFixed(2)})`);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO loyalty_adjustments (id,user_id,delta_paise,reason,actor,spend_before,spend_after,idempotency_key) VALUES (?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(), id, signed, reason, actor, before, before + signed, key),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'rewards_adjust',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ user_id: id, delta_paise: signed, reason, spend_before: before, spend_after: before + signed })),
    ]);
  } catch { return fail(409, "This adjustment was already recorded"); }
  await LOYALTY.syncTier(env.DB, id, `manual adjustment by ${actor}: ${reason}`).catch(() => {});
  return getCustomer(id, env);
}

// Refund record for a paid order (money is returned outside this system; this keeps spend and history honest).
async function refundOrder(id, body, actor, env) {
  const o = await env.DB.prepare("SELECT id,user_id,payment_status,paid_paise,refunded_paise FROM orders WHERE id=?").bind(id).first();
  if (!o) return fail(404, "Order not found");
  const intl = await INTLADM.hasIntl(env);
  const amount = rupeesToPaise(typeof body.amount_rupees === "string" || typeof body.amount_rupees === "number" ? body.amount_rupees : "");
  const reason = sanitiseText(body.reason, 200), key = typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 64) : "";
  if (amount === null || amount <= 0) return json({ error: "Enter the refund amount in rupees", fields: { amount_rupees: "Enter an amount" } }, 400);
  if (reason.length < 5) return json({ error: "Enter a reason", fields: { reason: "Reason required" } }, 400);
  if (key.length < 8) return fail(400, "Missing operation key");
  if (body.confirm !== true) return fail(400, "Please confirm the refund");
  if (o.payment_status !== "paid") return fail(409, "Only paid orders can be refunded");
  if (amount > o.paid_paise - o.refunded_paise) return fail(409, `Refund exceeds what is left to refund (₹${((o.paid_paise - o.refunded_paise) / 100).toFixed(2)})`);
  const rid = crypto.randomUUID();
  try {
    const res = await env.DB.batch([
      env.DB.prepare("UPDATE orders SET refunded_paise = refunded_paise + ?2, updated_at = unixepoch() WHERE id = ?1 AND payment_status = 'paid' AND refunded_paise = ?3 AND refunded_paise + ?2 <= paid_paise").bind(id, amount, o.refunded_paise),
      (intl ? env.DB.prepare("INSERT INTO order_refunds (id,order_id,amount_paise,reason,actor,idempotency_key,currency) SELECT ?1,?2,?3,?4,?5,?6,(SELECT currency FROM orders WHERE id=?2) WHERE changes() = 1") : env.DB.prepare("INSERT INTO order_refunds (id,order_id,amount_paise,reason,actor,idempotency_key) SELECT ?1,?2,?3,?4,?5,?6 WHERE changes() = 1")).bind(rid, id, amount, reason, actor, key),
      env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) SELECT ?1,?2,'order_refund',?3,?4 WHERE EXISTS (SELECT 1 FROM order_refunds WHERE id=?5)").bind(crypto.randomUUID(), actor, id, JSON.stringify({ amount_paise: amount, reason }), rid),
    ]);
    if (res[0].meta.changes !== 1) return fail(409, "The order changed while you were working. Refresh and try again.");
  } catch { return fail(409, "This refund was already recorded"); }
  if (o.user_id) await LOYALTY.syncTier(env.DB, o.user_id, "refund recorded").catch(() => {});
  await pointsSyncFor(env, id);
  if (intl && (await isIntlOrder(env, id))) await notify(env, id, "intl_refund", "refund-" + rid, { amount });
  return json({ ok: true, refunded_paise: o.refunded_paise + amount });
}

// ── Edit quantity / unit price on a placed order ─────────────────────
// Only an unpaid, unshipped, offline domestic order (see order-edit.js). Each line gets an explicit ex-GST unit price stored as
// items_json[].unit_paise; the server recomputes subtotal / GST / total the way checkout does and never trusts a client total.
// A quantity change on a line with reserved stock re-allocates that reservation (ready stock / pre-order) in the same atomic batch, with a movement row.
async function editLoad(env, id) {
  const o = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
  if (!o) return null;
  const items = parseItems(o.items_json), ids = [...new Set(items.map((i) => String(i && i.id)))];
  const prods = new Map(ids.length ? (await env.DB.prepare(`SELECT id,name,price_paise,all_inclusive FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results.map((p) => [p.id, p]) : []);
  const held = new Map((await env.DB.prepare("SELECT l.product_id,l.ready_qty,l.pre_qty,p.stock_qty,p.preorder_enabled,p.preorder_max,p.preordered_qty FROM order_stock_lines l JOIN products p ON p.id=l.product_id WHERE l.order_id=? AND l.released=0").bind(id).all()).results.map((r) => [r.product_id, r]));
  return { o, items, prods, held };
}

async function editInfo(env, id) {
  const d = await editLoad(env, id);
  if (!d) return { allowed: false, reason: "Order not found" };
  const why = OEDIT.whyNotEditable(d.o) || (d.items.length ? null : "This order has no items to edit");
  if (why) return { allowed: false, reason: why };
  const inOrder = new Set(d.items.map((i) => String(i.id)));
  const addable = (await env.DB.prepare("SELECT id,name,price_paise,all_inclusive FROM products WHERE active=1 ORDER BY name").all()).results
    .filter((p) => !inOrder.has(p.id)).map((p) => ({ id: p.id, name: p.name, unit_paise: p.price_paise, all_inclusive: !!p.all_inclusive, fixed: !!PRICING.PRODUCTS[p.id]?.fixed }));
  return { allowed: true, addable, lines: d.items.map((i) => {
    const p = d.prods.get(i.id) || {}, own = Number.isInteger(i.unit_paise);
    // Older orders do not store a line price (it came from the catalogue and discounts at checkout), so the catalogue price is only a starting point.
    return { id: i.id, name: p.name || i.id, qty: i.qty, unit_paise: own ? i.unit_paise : (p.price_paise ?? null), unit_from: own ? "order" : "catalogue",
      qty_locked: d.held.has(i.id), fixed: !!PRICING.PRODUCTS[i.id]?.fixed, all_inclusive: !!p.all_inclusive };
  }) };
}

async function editOrderItems(id, body, actor, env) {
  const d = await editLoad(env, id);
  if (!d) return fail(404, "Order not found");
  const { o, items, prods, held } = d;
  const why = OEDIT.whyNotEditable(o) || (items.length ? null : "This order has no items to edit");
  if (why) return fail(409, why);
  const raw = Array.isArray(body.lines) ? body.lines : [];
  if (raw.length !== items.length) return fail(400, "Send every line of the order");
  const fields = {}, restock = [], lines = items.map((it, i) => {
    const r = raw[i] && typeof raw[i] === "object" ? raw[i] : {};
    const qty = intIn(r.qty, 1, 100000), unit = rupeesToPaise(typeof r.unit_rupees === "string" || typeof r.unit_rupees === "number" ? r.unit_rupees : "");
    if (r.id !== it.id) fields["qty-" + i] = "The order changed. Close this and open it again";
    else if (qty === null) fields["qty-" + i] = "Enter a whole number, 1 or more";
    else if (PRICING.PRODUCTS[it.id]?.fixed && qty !== 1) fields["qty-" + i] = "A fixed kit is always quantity 1";
    else if (qty !== it.qty && held.has(it.id)) {
      // Take the old reservation back, then allocate the new quantity the way checkout does (ready stock first, the rest as pre-order if enabled).
      const h = held.get(it.id), avail = h.stock_qty + h.ready_qty, ready = Math.min(avail, qty), pre = h.preorder_enabled ? qty - ready : 0;
      if (items.filter((x) => x.id === it.id).length > 1) fields["qty-" + i] = "This product is on more than one line, so its quantity cannot be changed here";
      else if (!pre && ready < qty) fields["qty-" + i] = avail ? `Only ${avail} available` : "Out of stock";
      else if (pre && h.preorder_max != null && h.preordered_qty - h.pre_qty + pre > h.preorder_max) fields["qty-" + i] = "That is more than the pre-order limit allows";
      else restock.push({ id: it.id, h, ready, pre });
    }
    if (unit === null || unit < 1) fields["unit-" + i] = "Enter the price in rupees (at most 2 decimals)";
    return { qty, unit_paise: unit };
  });
  // New products added to the order (each product once; to change a product already on the order, edit its line).
  const rawAdd = Array.isArray(body.add) ? body.add.slice(0, 20) : [], adds = [];
  if (rawAdd.length) {
    const aids = [...new Set(rawAdd.map((a) => String(a && a.id)))];
    const ap = new Map((await env.DB.prepare(`SELECT id,name,all_inclusive,active,track_stock,stock_qty,preorder_enabled,preorder_max,preordered_qty FROM products WHERE id IN (${aids.map(() => "?").join(",")})`).bind(...aids).all()).results.map((p) => [p.id, p]));
    const seen = new Set(items.map((i) => i.id));
    rawAdd.forEach((a, j) => {
      const r = a && typeof a === "object" ? a : {}, p = ap.get(String(r.id));
      const qty = intIn(r.qty, 1, 100000), unit = rupeesToPaise(typeof r.unit_rupees === "string" || typeof r.unit_rupees === "number" ? r.unit_rupees : "");
      if (!p || !p.active) fields["add-id-" + j] = "Choose an active product";
      else if (seen.has(p.id)) fields["add-id-" + j] = "This product is already on the order. Edit its line instead";
      else seen.add(p.id);
      if (qty === null) fields["add-qty-" + j] = "Enter a whole number, 1 or more";
      else if (p && PRICING.PRODUCTS[p.id]?.fixed && qty !== 1) fields["add-qty-" + j] = "A fixed kit is always quantity 1";
      if (unit === null || unit < 1) fields["add-unit-" + j] = "Enter the price in rupees (at most 2 decimals)";
      if (p && p.active && qty !== null && !fields["add-qty-" + j] && p.track_stock) {
        const ready = Math.min(p.stock_qty, qty), pre = p.preorder_enabled ? qty - ready : 0;
        if (!pre && ready < qty) fields["add-qty-" + j] = p.stock_qty ? `Only ${p.stock_qty} available` : "Out of stock";
        else if (pre && p.preorder_max != null && p.preordered_qty + pre > p.preorder_max) fields["add-qty-" + j] = "That is more than the pre-order limit allows";
        else adds.push({ p, qty, unit, ready, pre, track: true });
        return;
      }
      if (p && p.active) adds.push({ p, qty, unit, track: false });
    });
  }
  if (Object.keys(fields).length) return json({ error: "Check the highlighted lines", fields }, 400);
  const allItems = [...items, ...adds.map((a) => ({ id: a.p.id, qty: a.qty }))], allLines = [...lines, ...adds.map((a) => ({ qty: a.qty, unit_paise: a.unit }))];
  const inclusive = new Set([...items.filter((i) => prods.get(i.id)?.all_inclusive).map((i) => i.id), ...adds.filter((a) => a.p.all_inclusive).map((a) => a.p.id)]);
  const calc = OEDIT.recompute(o, allItems, allLines, inclusive, PRICING.GST_PCT);
  if (calc.error) return fail(400, calc.error);
  const before = { subtotal: o.subtotal, gst: o.gst, total: o.total, shipping_paise: o.shipping_paise || 0 };
  const after = { subtotal: calc.subtotal, gst: calc.gst, total: calc.total, shipping_paise: o.shipping_paise || 0 };
  const nextJson = JSON.stringify(calc.items);
  // Re-entering today's price on an older order (no stored unit price) would only record a number, not change what the customer pays.
  if (!adds.length && calc.total === o.total && items.every((it, i) => it.qty === calc.items[i].qty && (!Number.isInteger(it.unit_paise) || it.unit_paise === calc.items[i].unit_paise))) return fail(400, "Nothing was changed");
  if (body.dry_run === true) return json({ ok: true, preview: true, before, after, lines: calc.items.map((i) => ({ id: i.id, qty: i.qty, unit_paise: i.unit_paise })) });
  const reason = sanitiseText(body.reason, 200);
  if (reason.length < 5) return json({ error: "Enter a reason", fields: { reason: "Reason required" } }, 400);
  if (body.confirm !== true) return fail(400, "Please confirm the change");
  const eid = crypto.randomUUID();
  // One atomic batch. The UPDATE only matches the order exactly as it was read (still unpaid, same items and total), so a payment or a
  // second edit made meanwhile stops this one; the audit and timeline rows are written only if the UPDATE changed a row.
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE orders SET items_json=?2, subtotal=?3, gst=?4, total=?5, qualifying_paise=?6, points_basis_paise=?7, updated_at=unixepoch() WHERE id=?1 AND items_json=?8 AND total=?9 AND status=?10 AND payment_status='unpaid' AND paid_paise=0")
      .bind(id, nextJson, calc.subtotal, calc.gst, calc.total, calc.qualifying, calc.pointsBasis, o.items_json, o.total, o.status),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,order_id,detail) SELECT ?1,?2,'order_edit_items',?3,?4 WHERE changes() = 1")
      .bind(eid, actor, id, JSON.stringify({ reason, before, after, items_before: items, items_after: calc.items, added: adds.map((a) => a.p.id) })),
    env.DB.prepare("INSERT INTO order_events (id,order_id,kind,status,note,customer_visible,actor,idempotency_key) SELECT ?1,?2,'note',NULL,?3,0,?4,?1 WHERE changes() = 1")
      .bind(eid, id, `Items edited: total ${(before.total / 100).toFixed(2)} → ${(after.total / 100).toFixed(2)}. ${reason}`, actor),
    // Stock follows the new quantity. Each statement needs this request's timeline row, so it runs only if the order UPDATE won.
    // Order matters: the movement row reads stock before the product update.
    ...restock.flatMap(({ id: pid, h, ready, pre }) => {
      const delta = h.ready_qty - ready, ev = "EXISTS (SELECT 1 FROM order_events WHERE id=?1)";
      return [
        ...(delta ? [env.DB.prepare(`INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,reference,admin,idempotency_key)
                      SELECT lower(hex(randomblob(16))),id,?5,?4,stock_qty,max(stock_qty+?4,0),'Order quantity edited',?2,?3,'edit-'||?1 FROM products WHERE id=?6 AND ${ev}`)
          .bind(eid, id, actor, delta, delta > 0 ? "in" : "out", pid)] : []),
        env.DB.prepare(`UPDATE products SET stock_qty=max(stock_qty+?2,0), preordered_qty=max(preordered_qty+?3,0), updated_at=unixepoch() WHERE id=?4 AND ${ev}`).bind(eid, delta, pre - h.pre_qty, pid),
        env.DB.prepare(`UPDATE order_stock_lines SET ready_qty=?2, pre_qty=?3 WHERE order_id=?4 AND product_id=?5 AND released=0 AND ready_qty=?6 AND pre_qty=?7 AND ${ev}`).bind(eid, ready, pre, id, pid, h.ready_qty, h.pre_qty),
      ];
    }),
    // Reserve stock for each new tracked product the way checkout does (ready stock first, the rest as pre-order), same guard as above.
    ...adds.filter((a) => a.track).flatMap(({ p, ready, pre }) => {
      const ev = "EXISTS (SELECT 1 FROM order_events WHERE id=?1)";
      return [
        env.DB.prepare(`INSERT INTO order_stock_lines (order_id,product_id,ready_qty,pre_qty) SELECT ?2,?3,?4,?5 WHERE ${ev}`).bind(eid, id, p.id, ready, pre),
        ...(ready ? [env.DB.prepare(`INSERT INTO inventory_movements (id,product_id,type,qty_change,prev_stock,new_stock,reason,reference,admin,idempotency_key)
                      SELECT lower(hex(randomblob(16))),id,'out',?4,stock_qty,max(stock_qty+?4,0),'Product added to order',?2,?3,'add-'||?1||'-'||id FROM products WHERE id=?5 AND ${ev}`)
          .bind(eid, id, actor, -ready, p.id)] : []),
        env.DB.prepare(`UPDATE products SET stock_qty=max(stock_qty-?2,0), preordered_qty=preordered_qty+?3, updated_at=unixepoch() WHERE id=?4 AND ${ev}`).bind(eid, ready, pre, p.id),
      ];
    }),
  ]);
  if (res[0].meta.changes !== 1) return fail(409, "The order changed while you were working. Refresh and try again.");
  return json({ ok: true, before, after });
}

// ── Cart milestones (campaigns) ──────────────────────────────────────
// A campaign pays an explicit reward (free shipping, or up to 20% off) once the cart's net product value (without GST) reaches the
// threshold. Never auto-applied beyond what is configured here; saved atomically with an audit row; never deleted (orders reference
// them), only deactivated. The percentage reward does not stack on quantity/member discounts unless "combinable" is chosen.
const CAMP_AUDIENCE = ["all", "signed_in", "members"];
const campDay = (v) => { const t = Date.parse(`${v}T00:00:00Z`); return Number.isNaN(t) ? null : Math.floor(t / 1000); };

function validateCampaign(b) {
  const errors = {}, f = {};
  const name = sanitiseText(b.name, 60); if (name.length < 2) errors.name = "Give the milestone a name"; else f.name = name;
  const th = rupeesToPaise(typeof b.threshold_rupees === "string" || typeof b.threshold_rupees === "number" ? b.threshold_rupees : "");
  if (th === null || th < 100 || th > 10_000_000) errors.threshold_rupees = "Threshold must be between ₹1 and ₹1,00,000"; else f.threshold_paise = th;
  if (!["free_shipping", "percent_off"].includes(b.reward_type)) errors.reward_type = "Choose a reward"; else f.reward_type = b.reward_type;
  if (f.reward_type === "percent_off") {
    const v = Number(b.reward_value);
    if (!Number.isFinite(v) || v <= 0 || v > 20 || Math.abs(Math.round(v * 100) - v * 100) > 1e-6) errors.reward_value = "Percentage must be above 0 and at most 20 (max 2 decimals)"; else f.reward_value = v;
  } else if (f.reward_type) f.reward_value = 0;
  if (!CAMP_AUDIENCE.includes(b.audience ?? "all")) errors.audience = "Invalid audience"; else f.audience = b.audience ?? "all";
  f.combinable = b.combinable === true ? 1 : 0; f.active = b.active === true ? 1 : 0;
  const date = (k, end) => { const v = b[k]; if (v === undefined || v === null || v === "") return null; if (typeof v !== "string" || !validDate(v)) { errors[k] = "Enter a valid date"; return undefined; } const t = campDay(v); return end ? t + 86399 : t; };
  f.starts_at = date("starts", false); f.ends_at = date("ends", true);
  if (f.starts_at && f.ends_at && f.ends_at < f.starts_at) errors.ends = "End date must be on or after the start date";
  for (const k of ["max_redemptions", "per_customer_limit"]) {
    const v = b[k]; if (v === undefined || v === null || v === "") { f[k] = null; continue; }
    const n = intIn(v, 1, 1_000_000); if (n === null) errors[k] = "Enter a whole number of 1 or more, or leave blank"; else f[k] = n;
  }
  return { f, errors };
}

async function listCampaigns(env) {
  const { results } = await env.DB.prepare(
    `SELECT c.*, (SELECT count(*) FROM orders o WHERE o.campaign_id=c.id AND o.status NOT IN ('cancelled','returned')) redemptions FROM cart_campaigns c ORDER BY c.threshold_paise, c.created_at`).all();
  const cfg = Object.fromEntries((await env.DB.prepare("SELECT key,value FROM membership_config").all()).results.map((r) => [r.key, r.value]));
  const minMargin = Number(cfg.min_margin_pct) || 20;
  const { results: prods } = await env.DB.prepare("SELECT name,price_paise,cost_paise FROM products WHERE active=1 AND cost_paise IS NOT NULL").all();
  return json({ campaigns: results.map((c) => {
    const warnings = [];
    if (c.reward_type === "percent_off") {
      const low = prods.filter((p) => p.price_paise * (1 - c.reward_value / 100) < p.cost_paise / (1 - minMargin / 100));
      if (low.length) warnings.push(`A ${c.reward_value}% reward takes ${low.length} product${low.length === 1 ? "" : "s"} below the ${minMargin}% minimum margin (${low.slice(0, 3).map((p) => p.name).join(", ")}${low.length > 3 ? ", …" : ""}). Campaign percentages are not margin-limited per product.`);
    }
    return { ...c, active: !!c.active, combinable: !!c.combinable, warnings };
  }), min_margin_pct: minMargin });
}

async function saveCampaign(body, actor, env) {
  const { f, errors } = validateCampaign(body);
  if (Object.keys(errors).length) return json({ error: "Please fix the highlighted values", fields: errors }, 400);
  const id = typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id.toLowerCase() : null;
  const cur = id ? await env.DB.prepare("SELECT * FROM cart_campaigns WHERE id=?").bind(id).first() : null;
  if (id && !cur) return fail(404, "Milestone not found");
  const nid = cur ? cur.id : crypto.randomUUID();
  if (body.confirm !== true) return fail(400, "Please confirm");
  const stmts = [cur
    ? env.DB.prepare("UPDATE cart_campaigns SET name=?2,active=?3,threshold_paise=?4,reward_type=?5,reward_value=?6,audience=?7,combinable=?8,starts_at=?9,ends_at=?10,max_redemptions=?11,per_customer_limit=?12,updated_at=unixepoch() WHERE id=?1")
        .bind(nid, f.name, f.active, f.threshold_paise, f.reward_type, f.reward_value, f.audience, f.combinable, f.starts_at, f.ends_at, f.max_redemptions, f.per_customer_limit)
    : env.DB.prepare("INSERT INTO cart_campaigns (id,name,active,threshold_paise,reward_type,reward_value,audience,combinable,starts_at,ends_at,max_redemptions,per_customer_limit) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)")
        .bind(nid, f.name, f.active, f.threshold_paise, f.reward_type, f.reward_value, f.audience, f.combinable, f.starts_at, f.ends_at, f.max_redemptions, f.per_customer_limit),
    env.DB.prepare("INSERT INTO audit_log (id,actor,action,detail) VALUES (?,?,'campaign_save',?)").bind(crypto.randomUUID(), actor, JSON.stringify({ id: nid, from: cur || null, to: f }))];
  await env.DB.batch(stmts);
  return listCampaigns(env);
}

// ── Router ────────────────────────────────────────────────────────────
const PUBLIC_ASSETS = { "/style.css": "/style.css", "/login.js": "/login.js", "/theme.js": "/theme.js" }; // theme.js: the sign-in page needs it too
const CRM_ASSETS = new Set(["/customers.js", "/crm-analytics.js", "/crm-campaigns.js", "/crm.css", "/membership.js", "/paylinks.js", "/partners.js", "/partners.css", "/leads.js", "/quotes.js", "/commissions.js", "/wholesale.js"]); // served only to signed-in admins

export default {
  async scheduled(event, env, ctx) {
    if (event && event.cron === ALERT_CRON) {
      ctx.waitUntil(queueOrderAlerts(env).catch((e) => console.error("order alerts failed:", e && e.message)).then(() => flushOutbox(env, { limit: 25 })));
      return;
    }
    ctx.waitUntil(Promise.all([crmScheduled(env), membershipTick(env).catch((e) => console.error('membership tick failed:', e && e.message)), flushOutbox(env, { limit: 25 }), commissionsDue(env.DB)]));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/webhooks/resend" && method === "POST") return await crmWebhook(request, env); // signature-verified inside

    if (!path.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") return fail(405, "Method not allowed");
      let asset = PUBLIC_ASSETS[path];
      if (!asset) {
        const user = await session(request, env);
        if (path === "/") asset = user ? "/app.html" : "/login.html";
        else if ((path === "/app.js" || path === "/home.js" || path === "/orders.js" || path === "/products.js" || path === "/pricing.js" || path === "/rewards.js" || path === "/intl.js" || CRM_ASSETS.has(path)) && user) asset = path;
        else return new Response("Not found", { status: 404, headers: SEC_HEADERS });
      }
      const res = await env.ASSETS.fetch(new Request(new URL(asset, url), { method: "GET" }));
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(SEC_HEADERS)) out.headers.set(k, v);
      out.headers.set("Cache-Control", "no-store");
      return out;
    }

    // State-changing requests must come from our own page (custom header forces a CORS preflight,
    // Origin is checked when present, and the cookie is SameSite=Strict).
    if (method !== "GET") {
      const origin = request.headers.get("Origin");
      if (request.headers.get("X-Requested-With") !== "ntagz-admin" || (origin && origin !== url.origin)) return fail(403, "Forbidden");
    }

    let body = {};
    if (method === "POST") {
      try { body = (request.headers.get("Content-Type") || "").includes("json") ? await request.json() : {}; } catch { return fail(400, "Invalid JSON"); }
      if (!body || typeof body !== "object") return fail(400, "Invalid JSON");
    }

    try {
      if (method === "POST" && path === "/api/auth/request") return await authRequest(body, env);
      if (method === "POST" && path === "/api/auth/verify") return await authVerify(body, env);

      const actor = await session(request, env);
      if (!actor) return fail(401, "Not signed in");

      if (method === "POST" && path === "/api/auth/logout") {
        await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash=?").bind(await sha256(cookieOf(request, COOKIE))).run();
        return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` });
      }
      if (method === "GET" && path === "/api/me") return json({ email: actor });
      { const ql = method === "POST" && path.match(/^\/api\/v1\/admin\/quotes\/([0-9a-f-]{36})\/payment-link$/); if (ql) return await quotePaymentLink(env, actor, ql[1], body); }
      if (path.startsWith("/api/v1/admin/")) return await adminV1(request, env, actor, body, ctx); // own envelope; already behind session + CSRF above
      if (method === "GET" && path === "/api/home") return await home(env);
      if (method === "GET" && path === "/api/orders") return await listOrders(url.searchParams, env);
      if (method === "GET" && path === "/api/orders.csv") return await exportCsv(url.searchParams, env);

      const m = path.match(/^\/api\/orders\/([0-9a-fA-F-]{8,64})(\/cash-received|\/payment-received|\/fulfilment|\/status|\/ship|\/dispatch|\/shipments\/[0-9a-fA-F-]{8,64})?$/);
      if (m) {
        const id = m[1];
        if (!m[2] && method === "GET") {
          const o = await getOrder(id, env);
          return o ? json(o) : fail(404, "Order not found");
        }
        if ((m[2] === "/cash-received" || m[2] === "/payment-received") && method === "POST") return await paymentReceived(id, body, actor, env);
        if ((m[2] === "/fulfilment" || m[2] === "/status") && method === "POST") return await changeStatus(id, body, actor, env);
        if (m[2] === "/ship" && method === "POST") return await shipOrder(id, body, actor, env);
        if (m[2] === "/dispatch" && method === "POST") return await setDispatch(id, body, actor, env);
        if (m[2] && m[2].startsWith("/shipments/") && method === "POST") return await correctShipment(id, m[2].slice(11), body, actor, env);
      }
      if (method === "GET" && path === "/api/products") return await listProducts(url.searchParams, env);
      if (method === "GET" && path === "/api/products/summary") return await productSummary(env);
      if (method === "POST" && path === "/api/products") return await createProduct(body, actor, env);
      if (method === "POST" && path === "/api/products/bulk-price/preview") return await previewBulkPrice(body, env);
      if (method === "POST" && path === "/api/products/bulk-price/apply") return await applyBulkPrice(body, actor, env);
      const pm = path.match(/^\/api\/products\/([a-z0-9][a-z0-9-]{0,63})(\/stock|\/active|\/duplicate|\/delete)?$/);
      if (pm) {
        const pid = pm[1];
        if (!pm[2] && method === "GET") { const p = await getProduct(pid, env); return p ? json(p) : fail(404, "Product not found"); }
        if (!pm[2] && method === "POST") return await updateProduct(pid, body, actor, env);
        if (pm[2] === "/stock" && method === "POST") return await adjustStock(pid, body, actor, env);
        if (pm[2] === "/active" && method === "POST") return await setActive(pid, body, actor, env);
        if (pm[2] === "/duplicate" && method === "POST") return await duplicateProduct(pid, actor, env);
        if (pm[2] === "/delete" && method === "POST") return await deleteProduct(pid, actor, env);
      }
      // International orders (all validated and audited in intl-admin.js)
      const idep = { json, fail, getOrder, notify, sha256 };
      const im = path.match(/^\/api\/orders\/([0-9a-fA-F-]{8,64})\/intl\/(destination|quote|payment-link|payment-received)$/);
      const dm = path.match(/^\/api\/orders\/([0-9a-fA-F-]{8,64})\/intl\/quote\/([0-9a-f-]{36})\/decision$/);
      if (method === "POST" && dm) return await INTLADM.recordQuoteDecision(dm[1], dm[2], body, actor, env, idep);
      if (method === "POST" && im) {
        const fn = { destination: INTLADM.destinationDecision, quote: INTLADM.sendQuote, "payment-link": INTLADM.attachPaymentLink, "payment-received": INTLADM.recordPayment }[im[2]];
        return await fn(im[1], body, actor, env, idep);
      }
      if (path === "/api/intl/products" && method === "GET") return json(await INTLADM.listIntlProducts(env));
      if (path === "/api/intl/settings" && method === "GET") return json(await INTLADM.getIntlSettings(env, sha256));
      if (path === "/api/intl/settings" && method === "POST") return await INTLADM.saveIntlSettings(body, actor, env, idep);
      if (path === "/api/intl/enquiries" && method === "GET") return json(await INTLADM.listEnquiries(url.searchParams, env));
      const em = path.match(/^\/api\/intl\/enquiries\/([0-9a-f-]{36})$/);
      if (em && method === "POST") return await INTLADM.updateEnquiry(em[1], body, actor, env, idep);
      if (method === "GET" && path === "/api/rewards") return await getRewards(env);
      if (method === "POST" && path === "/api/rewards") return await saveRewards(body, actor, env);
      if (method === "GET" && path === "/api/campaigns") return await listCampaigns(env);
      if (method === "POST" && path === "/api/campaigns") return await saveCampaign(body, actor, env);
      if (method === "GET" && path === "/api/customers") return await listCustomers(url.searchParams, env);
      const cm = path.match(/^\/api\/customers\/([0-9a-fA-F-]{8,64})(\/adjust)?$/);
      if (cm) {
        if (!cm[2] && method === "GET") return await getCustomer(cm[1], env);
        if (cm[2] && method === "POST") return await adjustSpend(cm[1], body, actor, env);
      }
      const rm = path.match(/^\/api\/orders\/([0-9a-fA-F-]{8,64})\/refund$/);
      if (rm && method === "POST") return await refundOrder(rm[1], body, actor, env);
      const em2 = path.match(/^\/api\/orders\/([0-9a-fA-F-]{8,64})\/items$/);
      if (em2 && method === "POST") return await editOrderItems(em2[1], body, actor, env);
      if (method === "GET" && path === "/api/pricing") return await getPricing(env);
      if (method === "POST" && path === "/api/pricing/preview") return await previewPricing(body, env);
      if (method === "POST" && path === "/api/pricing/publish") return await publishPricing(body, actor, env);
      if (method === "GET" && path === "/api/memberships") return await listMemberships(url.searchParams, env);
      const pl = await payLinkRoute({ env, actor, url, method, body, json, fail });
      if (pl) return pl;
      const crm = await crmRoute({ env, actor, request, url, method, body, json, fail, sec: SEC_HEADERS });
      if (crm) return crm;
      const mr = await membershipRoute({ env, actor, url, method, body, json, fail });
      if (mr) return mr;
      return fail(404, "Not found");
    } catch (e) {
      console.error("admin error", e && e.message);
      return fail(500, "Something went wrong");
    }
  },
};

// "New order" email to the super admin, for every order from every channel (online, offline, international, wholesale).
// Orders are written by three Workers, so instead of a hook in each this reads the one orders table every minute. Each order is queued once
// (UNIQUE dedupe key) in email_outbox, whose sender already retries. Orders older than WINDOW are never announced, so turning this on does not
// email the whole order history.
import INTL from "../../functions/lib/intl.js";
import { queueEmail } from "../../packages/platform-core/src/mail.js";

const WINDOW = 24 * 3600;
const BATCH = 25;
export const ALERT_CRON = "* * * * *"; // must match wrangler.jsonc

// The super admin is the first ADMIN_EMAILS entry, the same "owner" the CRM permissions use.
export const superAdmin = (env) => (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)[0] || "";

function itemLines(json, names) {
  try { return JSON.parse(json || "[]").map((i) => `${Number(i.qty) || 1} × ${names[i.id] || i.name || i.id || "Item"}`); } catch { return []; }
}

export async function queueOrderAlerts(env) {
  const to = superAdmin(env);
  if (!to) { console.error("order alerts: ADMIN_EMAILS is empty, nobody to email"); return 0; }
  const { results } = await env.DB.prepare(`SELECT id, name, state, country, market, currency, items_json, total, payment_method, payment_status, partner_id FROM orders o
    WHERE created_at > unixepoch() - ?1 AND NOT EXISTS (SELECT 1 FROM email_outbox e WHERE e.dedupe_key = 'order-alert:' || o.id) ORDER BY created_at LIMIT ?2`).bind(WINDOW, BATCH).all();
  if (!results.length) return 0;
  const names = Object.fromEntries((await env.DB.prepare("SELECT id, name FROM products").all()).results.map((p) => [p.id, p.name]));
  await env.DB.batch(results.map((o) => queueEmail(env.DB, {
    to, template: "order_placed", dedupeKey: `order-alert:${o.id}`,
    data: {
      ref: o.id.slice(0, 8), name: o.name || "Guest", place: [o.state, o.market === "INTL" ? o.country : ""].filter(Boolean).join(", "),
      total: INTL.money(o.total, o.currency || "INR"), paid: o.payment_status === "paid", method: String(o.payment_method || "").toUpperCase(),
      channel: o.market === "INTL" ? "International" : o.partner_id ? "Partner wholesale" : "", items: itemLines(o.items_json, names),
    },
  })));
  return results.length;
}

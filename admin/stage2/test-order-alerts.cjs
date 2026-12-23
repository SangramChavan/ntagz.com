// "New order" email to the super admin: every channel, once per order, never the old history, retried when the provider fails.
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { makeDb, root } = require("./d1shim.cjs");
let n = 0; const ok = (m) => console.log(`ok ${++n} ${m}`);

(async () => {
  const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
  const alerts = await imp("admin/src/order-alerts.js"), admin = (await imp("admin/src/index.js")).default;
  const { D1, sqlite, q } = makeDb();
  const env = { DB: D1, ADMIN_EMAILS: " Owner@Example.test , staff@example.test", RESEND_API_KEY: "re_test" };
  const order = (id, o = {}) => sqlite.prepare("INSERT INTO orders (id,txn_id,gateway,status,name,state,items_json,subtotal,gst,total,payment_method,payment_status,paid_paise,market,currency,country,created_at) VALUES (?,?,?,'placed',?,?,?,1000,180,?,?,?,0,?,?,?,unixepoch()-?)")
    .run(id, "tx-" + id, "x", o.name ?? "Asha", o.state ?? "Goa", o.items ?? '[{"id":"black-nfc-card","qty":10}]', o.total ?? 118000, o.method ?? "razorpay", o.pay ?? "paid", o.market ?? "IN", o.currency ?? "INR", o.country ?? "IN", o.age ?? 5);
  const sent = []; let status = 200; const realFetch = global.fetch;
  global.fetch = async (url, init) => { assert.equal(url, "https://api.resend.com/emails"); sent.push(JSON.parse(init.body)); return new Response("{}", { status }); };
  const tick = async (cron = alerts.ALERT_CRON) => { let p; await admin.scheduled({ cron }, env, { waitUntil: (x) => { p = x; } }); await p; };

  order("aaaaaaaa-0000-4000-8000-000000000001");
  order("bbbbbbbb-0000-4000-8000-000000000002", { name: "<b>Ravi</b>\r\nBcc: x@example.test", method: "cod", pay: "unpaid" });
  order("cccccccc-0000-4000-8000-000000000003", { market: "INTL", currency: "USD", country: "US", state: "CA", total: 4550, pay: "unpaid", method: "intl" });
  order("dddddddd-0000-4000-8000-000000000004", { age: 3 * 86400 });
  await tick();
  assert.equal(sent.length, 3); assert.ok(sent.every((m) => m.to.length === 1 && m.to[0] === "owner@example.test")); ok("paid, unpaid and international orders each email the super admin only; old orders do not");
  const by = (ref) => sent.find((m) => m.text.includes(ref));
  assert.match(by("aaaaaaaa").subject, /₹1,180\.00.*Asha.*\(paid\)/); assert.match(by("aaaaaaaa").text, /10 × .*NFC/i); assert.match(by("aaaaaaaa").text, /https:\/\/admin\.ntagz\.com\/#\/orders\?q=aaaaaaaa/); ok("the message has total, customer, items, payment state and a link to the order");
  assert.ok(!/[\r\n]/.test(by("bbbbbbbb").subject) && !by("bbbbbbbb").html.includes("<b>")); assert.match(by("bbbbbbbb").text, /Not paid yet \(COD\)/); ok("customer text cannot inject headers or HTML");
  assert.match(by("cccccccc").subject, /US\$45\.50/); assert.match(by("cccccccc").text, /International/); ok("international orders show US dollars");
  await tick(); assert.equal(sent.length, 3); ok("a second run sends nothing twice");

  status = 500; order("eeeeeeee-0000-4000-8000-000000000005"); await tick(); assert.equal(sent.length, 4);
  assert.equal(q("SELECT status FROM email_outbox WHERE dedupe_key LIKE '%eeeeeeee%'")[0].status, "pending");
  status = 200; sqlite.exec("UPDATE email_outbox SET next_attempt_at=0 WHERE status='pending'"); await tick(); assert.equal(sent.length, 5);
  assert.equal(q("SELECT status FROM email_outbox WHERE dedupe_key LIKE '%eeeeeeee%'")[0].status, "sent"); ok("a provider failure is retried until it is sent");

  for (let i = 0; i < 30; i++) order(`f${String(i).padStart(7, "0")}-0000-4000-8000-000000000006`);
  await tick(); await tick(); assert.equal(sent.length, 35); ok("a burst larger than one batch is finished on the next run");
  const cfg = require("node:fs").readFileSync(path.join(root, "admin/wrangler.jsonc"), "utf8"); assert.ok(cfg.includes(`"${alerts.ALERT_CRON}"`)); ok("the cron in wrangler.jsonc matches the one the Worker checks");
  assert.equal(await alerts.queueOrderAlerts({ DB: D1, ADMIN_EMAILS: "" }), 0); ok("no admin configured: nothing is queued");
  global.fetch = realFetch; console.log(`\n${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });

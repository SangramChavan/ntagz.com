// Shipping label payment banner: never PREPAID while money is owed. No server needed.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const src = readFileSync(new URL("../public/orders.js", import.meta.url), "utf8");
const part = src.slice(src.indexOf("// ── shipping label"), src.indexOf("// ── order side panel"));
const pay = vm.runInNewContext(part + ";labelPayment", { orderMoney: (_o, minor) => "₹" + minor / 100 });

assert.equal(pay({ payment_status: "paid", outstanding_paise: 0, payment_method: "razorpay" }), "PREPAID");
assert.equal(pay({ payment_status: "unpaid", outstanding_paise: 5000, payment_method: "cod" }), "COD · Collect ₹50");
assert.equal(pay({ payment_status: "unpaid", outstanding_paise: 5000, payment_method: "upi" }), "PAYMENT PENDING · ₹50");
assert.equal(pay({ payment_status: "paid", outstanding_paise: 5000, payment_method: "upi" }), "PAYMENT PENDING · ₹50");
console.log("all 4 shipping label checks passed");

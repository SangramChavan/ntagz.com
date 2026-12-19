// ntagz pricing engine — the ONE place a price is computed. Used by the payments Worker (checkout, offline orders, quotes,
// membership page) and by the admin Worker (pricing preview and warnings), so what the admin previews is what checkout charges.
// Pure functions, no I/O. Amounts follow the original checkout maths exactly (rupees, total rounded to whole rupees), so
// guest prices are unchanged by this module.
//
// Order of discounts, per line:
//   1. regular price (admin catalogue in D1; static table only as a fallback)
//   2. bulk tier by pieces (10 / 15 / 25 %) — everyone
//   3. member % (products.member_discount_pct) — only an active member, only while member pricing is live, never on fixed kits
//   4. guardrails, which only ever shrink the MEMBER part: combined discount <= max_total_discount_pct, and when a cost price
//      is known, the ex-GST unit price stays at or above cost / (1 - min_margin_pct).
// There is no other discount type, so nothing else can stack.

// Product STRUCTURE for checkout (pack size, MOQ, fixed kits, all-inclusive). Prices and member discounts come from the admin
// catalogue in D1 (products.price_paise, products.member_discount_pct); prices here are only a fallback if D1 is unreachable.
// A product must be listed here to be sold through checkout.
const PRODUCTS = {
  "sample-kit":                   { price: 2793.6, fixed: true, allInclusive: false },
  "black-nfc-card":               { price: 44.5 },
  "white-nfc-card":               { price: 45.94 },
  "white-inkjet-nfc-card":        { price: 50.11 },
  "google-review-nfc-card":       { price: 95 },
  "google-review-nfc-stand-5x5":  { price: 99, allInclusive: true },
  "google-review-nfc-stand-10x10":{ price: 149, allInclusive: true },
  "google-review-nfc-stand-12x12":{ price: 199, allInclusive: true },
  "google-review-nfc-qr-stand-custom-10x10": { price: 2000, allInclusive: true, moq: 1 }, // custom-made, sold singly (the default minimum is 10)
  "nfc-card-custom-printing":     { price: 108 },
  "anti-metal-tag":               { price: 37.15 },
  "ntag216-adhesive-tag":         { price: 28.08 },
  "nfc-coin":                     { price: 28.8 },
  "mini-nfc-tag":                 { price: 27.36 },
  "micro-flex-fpc":               { price: 108 },
  "nfc-inlay-80x50":              { price: 55.39 },
  "nfc-wristband":                { price: 80 },
  "nfc-ring-black-9":             { price: 399 },
  "nfc-ring-black-10":            { price: 399 },
  "nfc-ring-white-9":             { price: 399 },
  "nfc-ring-white-10":            { price: 399 },
  "uhf-rfid-label":               { price: 358.56, packSize: 10, moq: 1 },
  "rfid-card-custom-printing":    { price: 75 },
};

// Group minimums: items sharing a moqGroup must also reach this combined quantity. No product uses a group today (every product
// has its own minimum of 10); kept for future bundles. Keep in step with js/catalog.js.
const GROUP_MOQ = { GR: 10 };
const GST_PCT = 18;
const BULK_TIERS = [ // pieces threshold -> %
  { min: 5000, pct: 25 }, { min: 1000, pct: 15 }, { min: 500, pct: 10 },
];
const SHIPPING = { freeAbove: 2000, homeState: "Maharashtra", home: 40, rest: 80 };
const MAX_MEMBER_PCT = 50; // hard ceiling the admin cannot exceed

const bulkPctFor = (pieces) => { for (const t of BULK_TIERS) if (pieces >= t.min) return t.pct; return 0; };
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

// membership_config rows ({key: value}) -> typed settings with safe defaults.
function settingsFrom(cfg = {}) {
  return {
    live: cfg.discounts_live === "1",
    feePaise: Math.max(0, parseInt(cfg.fee_paise, 10) || 99900),
    durationDays: Math.min(Math.max(parseInt(cfg.duration_days, 10) || 365, 1), 1095),
    maxTotalPct: Math.min(Math.max(num(cfg.max_total_discount_pct, 30), 0), 90),
    minMarginPct: Math.min(Math.max(num(cfg.min_margin_pct, 20), 0), 90),
    // Spending-tier rewards (loyalty). Off until an admin switches it on. combine: how a tier discount and a paid-membership
    // discount meet on one product: "best_of" (customer gets the higher one, default) or "stack" (both, still under the cap).
    loyaltyLive: cfg.loyalty_live === "1",
    loyaltyCombine: cfg.loyalty_combine === "stack" ? "stack" : "best_of",
    checkoutOffer: cfg.checkout_offer === "1", // offer membership inside checkout (needs migration 0016)
    // Welcome credit: taken off the membership fee on the order where a first-time member joins, when that order's product value
    // (after discounts, without GST or shipping) reaches the minimum. Missing settings mean no credit.
    welcomeCreditPaise: Math.max(0, parseInt(cfg.welcome_credit_paise, 10) || 0),
    welcomeCreditMinPaise: Math.max(0, parseInt(cfg.welcome_credit_min_order_paise, 10) || 0),
    welcomeCreditCombinable: cfg.welcome_credit_combinable === "1", // "0": not on an order that already has a cart-milestone reward
  };
}

// Welcome credit (paise) for an order that buys membership. total: priceCart's result for the member-priced cart. firstTime: the
// customer has never held a membership. Whole rupees only, and never more than the fee it is taken from.
function welcomeCreditFor(settings, total, firstTime) {
  const s = settings || settingsFrom({});
  if (!firstTime || !total || s.welcomeCreditPaise < 100) return 0;
  if ((total.qualifyingPaise || 0) < s.welcomeCreditMinPaise) return 0;
  if (!s.welcomeCreditCombinable && total.campaign) return 0;
  return Math.min(Math.floor(s.welcomeCreditPaise / 100) * 100, s.feePaise);
}

// Effective member % for one unit after guardrails. listPrice in rupees (as charged, GST-inclusive for all-inclusive items).
// Returns { pct, limit: null | "cap" | "margin" }.
function memberPctFor({ listPrice, costPaise, allInclusive, bulkPct, requestedPct, settings }) {
  let m = Math.min(Math.max(requestedPct || 0, 0), MAX_MEMBER_PCT), limit = null;
  if (m <= 0) return { pct: 0, limit: null };
  const cap = settings.maxTotalPct;
  if (bulkPct + m - (bulkPct * m) / 100 > cap + 1e-9) {
    m = bulkPct >= cap ? 0 : (1 - (100 - cap) / (100 - bulkPct)) * 100;
    limit = "cap";
  }
  if (costPaise != null && costPaise > 0 && settings.minMarginPct > 0 && listPrice > 0) {
    const exGst = allInclusive ? listPrice / (1 + GST_PCT / 100) : listPrice; // all-inclusive prices carry GST
    const floor = costPaise / 100 / (1 - settings.minMarginPct / 100);
    const afterBulk = exGst * (100 - bulkPct) / 100;
    if (afterBulk * (100 - m) / 100 < floor - 1e-9) {
      m = afterBulk <= floor ? 0 : (1 - floor / afterBulk) * 100;
      limit = "margin";
    }
  }
  return { pct: Math.max(0, Math.floor(m * 100) / 100), limit }; // round DOWN to 0.01% so a guardrail is never overshot
}

// Partner (wholesale) unit price, ex-GST, in whole paise. band = {discountBp, minMarginBp}, both set by HQ (nothing is defaulted here).
//   price = retailExPaise x (1 - discountBp/10000), but never below the floor cost x (1 + minMarginBp/10000) and never above retail.
// If retail itself is under the floor the partner pays retail (no discount) and limit is "retail" so HQ can see why.
// Fails closed: no band, no margin or no cost means no partner price. Rounded UP to the paisa so the floor is never undershot.
const ceilDiv = (a, b) => Math.floor((a + b - 1) / b);
function partnerUnit({ price, allInclusive, costPaise, band }) {
  if (!band || !Number.isInteger(band.discountBp) || band.discountBp < 0 || band.discountBp > 9000) return { ok: false, reason: "no_band" };
  if (!Number.isInteger(band.minMarginBp) || band.minMarginBp < 0 || band.minMarginBp > 10000) return { ok: false, reason: "no_margin" };
  if (!Number.isInteger(costPaise) || costPaise <= 0) return { ok: false, reason: "no_cost" };
  const retailExPaise = Math.round((allInclusive ? price / (1 + GST_PCT / 100) : price) * 100); // the band applies to the ex-GST price
  const floorPaise = ceilDiv(costPaise * (10000 + band.minMarginBp), 10000);
  const discounted = ceilDiv(retailExPaise * (10000 - band.discountBp), 10000);
  let unitExPaise = discounted, limit = null;
  if (floorPaise >= retailExPaise) { unitExPaise = retailExPaise; limit = "retail"; }
  else if (discounted < floorPaise) { unitExPaise = floorPaise; limit = "floor"; }
  return { ok: true, retailExPaise, unitExPaise, floorPaise, limit, pct: retailExPaise > 0 ? Math.round((retailExPaise - unitExPaise) / retailExPaise * 10000) / 100 : 0 };
}

// Minimum order for one product: fixed kits 1; else the admin value (products.moq) when set; else the static table; else 10.
const moqFor = (product, row) => (product.fixed ? 1 : row && Number.isInteger(row.moq) && row.moq >= 1 ? row.moq : product.moq || 10);

// items: [{id, qty}]. products: static structure table {id: {price, fixed, moq, packSize, allInclusive}}.
// live: D1 rows by id (price_paise, member_discount_pct, cost_paise) or null. member: true only for a verified active member.
// Returns null for any invalid cart (unknown product, bad qty, below MOQ, too many lines, absurd total).
function combinePct(paid, tier, mode) {
  if (paid > 0 && tier > 0 && mode === "stack") return paid + tier - (paid * tier) / 100;
  return Math.max(paid, tier);
}

// loyalty: null, or {pct, tier} for a customer whose spending tier currently earns a discount. Per product: only if
// products.loyalty_eligible, and never above that product's loyalty_max_pct when set (0 = excluded).
// partner: {discountBp, minMarginBp} switches to wholesale pricing: the band REPLACES bulk/member/loyalty (nothing stacks), the callers pass no campaigns or points.
function priceCart(items, { products, live, state, member, settings, loyalty, campaigns, redeemPaise, partner }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) return null;
  const s = settings || settingsFrom({});
  const groupQty = {};
  for (const it of items) { const g = products[it && it.id] && products[it.id].moqGroup; if (g && Number.isSafeInteger(it.qty)) groupQty[g] = (groupQty[g] || 0) + it.qty; }
  for (const g in groupQty) if (groupQty[g] < GROUP_MOQ[g]) return null;
  let regular = 0, inclusive = 0, pieces = 0, list = 0, bulkOff = 0, memberOff = 0, qualifying = 0, pointsElig = 0, memberSaving = 0, partnerOff = 0;
  const lines = [];
  for (const item of items) {
    const product = products[item && item.id];
    const qty = item && item.qty;
    if (!product || !Number.isSafeInteger(qty) || qty < moqFor(product, live && live[item.id]) || qty > 100000) return null;
    if (product.fixed && qty !== 1) return null;
    const row = live && live[item.id];
    const linePieces = qty * (product.packSize || 1);
    if (partner) {
      const pu = row ? partnerUnit({ price: row.price_paise / 100, allInclusive: !!product.allInclusive, costPaise: row.cost_paise, band: partner }) : { ok: false };
      if (!pu.ok) return null;
      const net = pu.unitExPaise * qty / 100; // GST is added on top for wholesale, so the line is never "all-inclusive"
      regular += net; qualifying += net; pieces += product.fixed ? 70 : linePieces; list += pu.retailExPaise * qty / 100; partnerOff += (pu.retailExPaise - pu.unitExPaise) * qty / 100;
      lines.push({ id: item.id, qty, unitPrice: pu.unitExPaise / 100, retailUnit: pu.retailExPaise / 100, bulkPct: 0, memberPct: 0, partnerPct: pu.pct, requestedMemberPct: 0, source: "partner", limit: pu.limit, net, allInclusive: false });
      continue;
    }
    const bulk = product.fixed ? 0 : bulkPctFor(linePieces);
    const price = row ? row.price_paise / 100 : product.price;
    const paidReq = member && s.live && !product.fixed && row ? Number(row.member_discount_pct) || 0 : 0;
    let tierReq = 0;
    if (loyalty && loyalty.pct > 0 && !product.fixed && row && row.loyalty_eligible !== 0) {
      tierReq = row.loyalty_max_pct !== null && row.loyalty_max_pct !== undefined ? Math.min(loyalty.pct, Number(row.loyalty_max_pct) || 0) : loyalty.pct;
    }
    const requested = combinePct(paidReq, tierReq, s.loyaltyCombine);
    const mp = memberPctFor({ listPrice: price, costPaise: row ? row.cost_paise : null, allInclusive: !!product.allInclusive, bulkPct: bulk, requestedPct: requested, settings: s });
    const source = mp.pct <= 0 ? null : paidReq > 0 && tierReq > 0 && s.loyaltyCombine === "stack" ? "both" : paidReq >= tierReq ? "membership" : "tier";
    const afterBulk = price * qty * (100 - bulk) / 100;
    const net = afterBulk * (100 - mp.pct) / 100; // same expression as the original calculateTotal
    if (product.allInclusive) inclusive += net; else regular += net;
    pieces += product.fixed ? 70 : linePieces;
    list += price * qty; bulkOff += price * qty - afterBulk; memberOff += afterBulk - net;
    qualifying += product.allInclusive ? net / (1 + GST_PCT / 100) : net; // net product value without GST (all-inclusive prices carry it)
    // Rewards Membership inputs (the caller decides whether points are live): the net value of lines that earn points, and what the PAID membership took off
    // (a spending-tier discount is not a membership saving; when both apply, the line's discount is split in proportion to the two requests).
    if (member && row && row.points_eligible !== 0) pointsElig += product.allInclusive ? net / (1 + GST_PCT / 100) : net;
    if (mp.pct > 0 && paidReq > 0) memberSaving += (afterBulk - net) * (source === "both" ? paidReq / (paidReq + tierReq) : source === "membership" ? 1 : 0);
    lines.push({ id: item.id, qty, unitPrice: price, bulkPct: bulk, memberPct: mp.pct, requestedMemberPct: requested, source, limit: mp.limit, net, allInclusive: !!product.allInclusive });
  }
  // Cart milestones: `campaigns` are pre-filtered by the caller (active, in date, audience, limits). The best one the cart has reached applies,
  // never more than one. A percentage reward does not stack on quantity or member discounts unless that campaign says combinable.
  const cartValue = qualifying; // net product value without GST, after the discounts above
  let campaign = null, campaignOff = 0, campaignNote = null, nextCampaign = null;
  const list_ = Array.isArray(campaigns) ? campaigns : [];
  const reached = list_.filter((c) => cartValue * 100 + 1e-6 >= c.threshold_paise);
  const hasOtherDiscount = bulkOff > 0.004 || memberOff > 0.004;
  const baseShip = (r, i) => (state ? (i > 0 || (r + i) >= SHIPPING.freeAbove ? 0 : state === SHIPPING.homeState ? SHIPPING.home : SHIPPING.rest) : 0);
  let best = null;
  for (const c of reached) {
    let benefit = 0;
    if (c.reward_type === "free_shipping") benefit = baseShip(regular, inclusive);
    else if (c.reward_type === "percent_off") {
      if (hasOtherDiscount && !c.combinable) { campaignNote = campaignNote || `${c.name}: not applied because this cart already has a quantity or member discount`; continue; }
      benefit = (regular + inclusive) * Math.min(Number(c.reward_value) || 0, 20) / 100;
    }
    if (benefit > 0 && (!best || benefit > best.benefit + 1e-9 || (Math.abs(benefit - best.benefit) <= 1e-9 && c.threshold_paise < best.c.threshold_paise))) best = { c, benefit };
  }
  if (best) {
    campaign = best.c;
    if (best.c.reward_type === "percent_off") {
      const f = 1 - Math.min(Number(best.c.reward_value) || 0, 20) / 100;
      campaignOff = best.benefit; regular *= f; inclusive *= f; qualifying *= f; pointsElig *= f;
    }
  }
  // The next milestone worth promising: unmet, and not a percentage reward that this cart's existing discounts would block.
  nextCampaign = list_.filter((c) => cartValue * 100 + 1e-6 < c.threshold_paise && !(c.reward_type === "percent_off" && hasOtherDiscount && !c.combinable))
    .sort((a, b) => a.threshold_paise - b.threshold_paise)[0] || null;
  const taxable = regular + inclusive;
  let shipping = baseShip(regular, inclusive);
  let shippingWaived = 0;
  if (campaign && campaign.reward_type === "free_shipping" && shipping > 0) { shippingWaived = shipping; shipping = 0; }
  // Points redemption (already validated and capped by the caller against the balance and the per-order limit) is a discount on the
  // taxable value, applied after every other discount. Shipping was decided above on the pre-redemption cart, so spending points can
  // never push a cart under the free-shipping line.
  let pointsOff = 0;
  if (Number.isSafeInteger(redeemPaise) && redeemPaise > 0 && taxable > 0) {
    pointsOff = Math.min(redeemPaise / 100, taxable * 0.5);
    const f = 1 - pointsOff / taxable;
    regular *= f; inclusive *= f; qualifying *= f; pointsElig *= f;
  }
  const gst = Math.round(regular * GST_PCT / 100);
  const amount = Math.round(regular + gst + inclusive + shipping);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 10000000) return null;
  const r2 = (x) => Math.round(x * 100) / 100;
  // qualifyingPaise: what this order is worth to the spending tiers (after discounts, without GST and shipping). Frozen on the order.
  return { pointsBasisPaise: Math.round(pointsElig * 100), pointsDiscountPaise: Math.round(pointsOff * 100), memberSavingPaise: Math.round(memberSaving * 100), amount, pieces, gst, shipping, shippingPaise: Math.round(shipping * 100), qualifyingPaise: Math.round(qualifying * 100), subtotal: r2(list), partnerDiscountPaise: Math.round(partnerOff * 100), bulkDiscount: r2(bulkOff), memberDiscount: r2(memberOff), memberDiscountPaise: Math.round(memberOff * 100), member: memberOff > 0.004,
    campaign: campaign ? { id: campaign.id, name: campaign.name, type: campaign.reward_type, value: Number(campaign.reward_value) || 0 } : null,
    campaignDiscountPaise: Math.round(campaignOff * 100 + shippingWaived * 100), campaignNote,
    nextCampaign: nextCampaign ? { id: nextCampaign.id, name: nextCampaign.name, type: nextCampaign.reward_type, value: Number(nextCampaign.reward_value) || 0, remainingPaise: Math.round(nextCampaign.threshold_paise - cartValue * 100) } : null,
    cartValuePaise: Math.round(cartValue * 100), lines };
}

// Admin view of one product's member price: what members actually pay at each bulk tier, and why it may be limited.
function memberPriceReport(product, row, settings) {
  const price = row.price_paise / 100;
  const tiers = [0, ...BULK_TIERS.map((t) => t.pct).reverse()].map((bulk) => {
    const mp = product && product.fixed ? { pct: 0, limit: null }
      : memberPctFor({ listPrice: price, costPaise: row.cost_paise, allInclusive: !!(product ? product.allInclusive : row.all_inclusive), bulkPct: bulk, requestedPct: row.member_discount_pct, settings });
    const unit = price * (100 - bulk) / 100 * (100 - mp.pct) / 100;
    return { bulkPct: bulk, memberPct: mp.pct, limit: mp.limit, unitPrice: Math.round(unit * 100) / 100 };
  });
  const warnings = [];
  const req = Number(row.member_discount_pct) || 0;
  if (product && product.fixed && req > 0) warnings.push("Fixed-price kits never get member pricing.");
  if (!product) warnings.push("Not sold by the storefront checkout yet (not in the built-in catalogue), so this setting has no effect.");
  if (req > 0 && (row.cost_paise == null)) warnings.push("No cost price: margin protection cannot run for this product. Add a cost price in Products.");
  if (row.cost_paise != null && row.cost_paise > row.price_paise) warnings.push("Regular price is below cost.");
  if (tiers.some((t) => t.limit === "cap")) warnings.push(`Combined discount cap (${settings.maxTotalPct}%) reduces the member discount at ${tiers.filter((t) => t.limit === "cap").map((t) => tierLabel(t.bulkPct)).join(", ")}.`);
  if (tiers.some((t) => t.limit === "margin")) warnings.push(`Minimum margin (${settings.minMarginPct}%) reduces the member discount at ${tiers.filter((t) => t.limit === "margin").map((t) => tierLabel(t.bulkPct)).join(", ")}.`);
  return { tiers, warnings };
}

// HQ view of one product's partner price: what the band gives, whether the floor or retail limits it, and where the PUBLIC bulk tiers
// (which a retail customer can reach by quantity alone) land at or below it. Partner pricing never stacks with bulk tiers.
function partnerPriceReport(product, row, band) {
  const price = row.price_paise / 100;
  const pu = partnerUnit({ price, allInclusive: !!(product ? product.allInclusive : row.all_inclusive), costPaise: row.cost_paise, band });
  const retailExPaise = pu.ok ? pu.retailExPaise : Math.round((product && product.allInclusive ? price / (1 + GST_PCT / 100) : price) * 100);
  const bulk = [...BULK_TIERS].sort((a, b) => a.min - b.min).map((t) => {
    const unitExPaise = Math.round(retailExPaise * (100 - t.pct) / 100);
    return { pieces: t.min, pct: t.pct, unitExPaise, atOrBelowPartner: pu.ok && unitExPaise <= pu.unitExPaise, belowFloor: pu.ok && unitExPaise < pu.floorPaise };
  });
  const warnings = [];
  if (!pu.ok) warnings.push({ no_band: "No discount band is set for this partner type.", no_margin: "The minimum Ntagz margin is not set.", no_cost: "No cost price: partner pricing is refused for this product. Enter the cost in Products." }[pu.reason]);
  else {
    if (pu.limit === "floor") warnings.push(`The floor (cost + ${band.minMarginBp / 100}%) limits the discount to ${pu.pct}%.`);
    if (pu.limit === "retail") warnings.push("Retail is already below the floor, so partners pay retail with no discount.");
    const hit = bulk.filter((b) => b.atOrBelowPartner);
    if (hit.length) warnings.push(`A retail customer buying ${hit.map((b) => b.pieces.toLocaleString("en-IN") + "+ pcs").join(", ")} pays the same or less than a partner (bulk tiers ${hit.map((b) => b.pct + "%").join(", ")}).`);
    const under = bulk.filter((b) => b.belowFloor);
    if (under.length) warnings.push(`The public bulk price at ${under.map((b) => b.pieces.toLocaleString("en-IN") + "+ pcs").join(", ")} is below the partner floor.`);
  }
  if (!product) warnings.push("Not sold by the storefront checkout yet, so partners cannot order it.");
  return { status: pu.ok ? "priced" : pu.reason, retailExPaise, unitExPaise: pu.ok ? pu.unitExPaise : null, pct: pu.ok ? pu.pct : null, limit: pu.ok ? pu.limit : null, floorPaise: pu.ok ? pu.floorPaise : null, bulk, warnings };
}
const tierLabel = (pct) => (pct === 0 ? "regular quantities" : `${BULK_TIERS.find((t) => t.pct === pct).min}+ pcs`);

module.exports = { PRODUCTS, GROUP_MOQ, GST_PCT, BULK_TIERS, SHIPPING, MAX_MEMBER_PCT, bulkPctFor, settingsFrom, welcomeCreditFor, memberPctFor, moqFor, priceCart, memberPriceReport, partnerUnit, partnerPriceReport };

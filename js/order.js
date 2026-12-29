/* ═══════════════════════════════════════════════════════════════
   ntagz — ORDER / QUOTE BUILDER
   ───────────────────────────────────────────────────────────────
   Product data lives in js/catalog.js and is shared with the
   homepage grid. Never hard-code a product in this file.
   ═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  var CATALOG = window.NTAGZ_CATALOG;
  var CART = window.NTAGZ_CART;
  var PRODUCTS = CATALOG.products;
  var TIERS = CATALOG.tiers;
  var SHIP = CATALOG.shipping;

  /* Active category filter: 'nfc' | 'rfid' */
  var activeCategory = 'nfc';

  /* State */
  var selectedIds = [];
  var quantities = {};
  var fetchedCity = '', fetchedState = '';
  var $ = function (id) { return document.getElementById(id); };

  /* This page IS the cart's checkout step — every selection change
     is mirrored back into localStorage so the header badge (and any
     other tab) stays accurate. */
  function syncCart() {
    if (!CART) return;
    var cart = {};
    selectedIds.forEach(function (id) {
      var p = CATALOG.byId(id);
      var qty = p.fixed ? 1 : (quantities[id] || 0);
      if (qty > 0) cart[id] = qty;
    });
    CART.write(cart);
  }

  /* ── FORMATTING ───────────────────────────────────────────── */
  var fmt = function (n) {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency', currency: 'INR',
      minimumFractionDigits: 0, maximumFractionDigits: 0
    }).format(n);
  };
  var fmtNum = function (n) {
    return new Intl.NumberFormat('en-IN', {
      minimumFractionDigits: 0, maximumFractionDigits: 0
    }).format(n);
  };
  /* Unit rates can carry paise (e.g. ₹32.80) — keep them exact. */
  var fmtRate = function (n) {
    return '₹' + new Intl.NumberFormat('en-IN', {
      minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2
    }).format(n);
  };
  var esc = function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };
  var sanitize = function (v, max) {
    return String(v || '').replace(/[^\w\s.,\-/#&()]/gi, '').trim().substring(0, max || 80);
  };

  /* Neutral tile drawn for products that have no photo yet. */
  var PLACEHOLDER = '<svg class="prod-thumb-ph" viewBox="0 0 40 40" aria-hidden="true">' +
    '<rect x="5" y="9" width="30" height="22" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
    '<path d="M22 15.5a6 6 0 0 1 0 9M25.5 13a10 10 0 0 1 0 14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round"/>' +
    '<rect x="9.5" y="14" width="6" height="5" rx="1.2" fill="currentColor" opacity=".55"/></svg>';

  function thumb(p, cls) {
    if (!p.image) return '<span class="' + cls + ' is-placeholder">' + PLACEHOLDER + '</span>';
    return '<span class="' + cls + '"><img src="' + esc(p.image) + '" alt="' + esc(p.name) +
      '" loading="lazy" decoding="async" onerror="this.remove()"></span>';
  }

  /* ── QUOTE HEADER ─────────────────────────────────────────── */
  var quoteNum = 'QT-' + Math.random().toString(36).substring(2, 8).toUpperCase();
  $('quoteNum').textContent = quoteNum;

  var now = new Date();
  var valid = new Date(now); valid.setDate(valid.getDate() + 15);
  var fmtDate = function (d) {
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  $('quoteDate').textContent = fmtDate(now);
  $('quoteValidUntil').textContent = fmtDate(valid);

  /* ── UPI QR ───────────────────────────────────────────────── */
  var qrcodeContainer = new QRCode($('qrcode'), {
    width: 140, height: 140,
    colorDark: '#1A1714', colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.M
  });

  /* ── PRE-ORDER HELPERS (live.preorder comes from the admin catalogue) ── */
  function preOf(p) { return (p.live && p.live.preorder) || null; }
  /* Largest quantity the server will accept; Infinity = uncapped. */
  function capFor(p) {
    var pre = preOf(p);
    return pre && pre.max_qty != null ? pre.ready_qty + pre.max_qty : Infinity;
  }
  function isUnavailable(p) {
    return !!(p.live && p.live.available === false) || (!p.fixed && capFor(p) < CATALOG.moqFor(p));
  }
  function clampQty(p, q) { return Math.min(q, capFor(p)); }
  /* "X ready to ship, Y pre-order (dispatch: …)" — empty unless part of the line is pre-order. */
  function splitText(p, qty) {
    var pre = preOf(p);
    if (!pre || qty <= 0) return '';
    var ready = Math.min(qty, pre.ready_qty), po = qty - ready;
    if (po <= 0) return '';
    return (ready > 0 ? fmtNum(ready) + ' ready to ship, ' : '') + fmtNum(po) + ' pre-order' +
      (pre.dispatch ? ' (dispatch: ' + pre.dispatch + ')' : '');
  }

  /* ── PRODUCT GRID ─────────────────────────────────────────── */
  function renderGrid() {
    var grid = $('productGrid');
    var visible = PRODUCTS.filter(function (p) {
      return (p.category === activeCategory || p.category === 'both') && !(p.live && p.live.active === false);
    });

    grid.innerHTML = visible.map(function (p) {
      var selected = selectedIds.indexOf(p.id) > -1;
      var unit = p.unitLabel || p.unit || 'pc';
      var soldOut = isUnavailable(p);
      var pre = preOf(p);
      var status = '';
      if (soldOut) status = '<span class="prod-oos">Out of stock</span>';
      else if (pre) {
        status = pre.ready_qty === 0
          ? '<span class="prod-pre">Pre-order</span>'
          : '<span class="prod-ready">Ready to order</span>';
        if (pre.message) status += '<span class="prod-premsg">' + esc(pre.message) + '</span>';
        if (pre.dispatch) status += '<span class="prod-premsg">Dispatch: ' + esc(pre.dispatch) + '</span>';
      }
      if (!soldOut && p.live && p.live.low && p.live.left) {
        status += '<span class="prod-low">Only ' + fmtNum(p.live.left) + ' left</span>';
      }
      return '' +
        '<button type="button" class="prod-card' + (p.fixed ? ' bundle-card' : '') +
        (selected ? ' selected' : '') + '" data-id="' + esc(p.id) + '" aria-pressed="' +
        (selected ? 'true' : 'false') + '"' + (soldOut ? ' disabled' : '') + '>' +
        '<span class="check" aria-hidden="true">' +
        '<svg viewBox="0 0 10 8"><path d="M1 4L3.5 6.5L9 1" stroke="#fff" stroke-width="1.8" ' +
        'stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg></span>' +
        thumb(p, 'prod-thumb') +
        '<span class="prod-body">' +
        (p.badge ? '<span class="prod-badge">' + esc(p.badge) + '</span>' : '') +
        '<span class="prod-name">' + esc(p.name) + '</span>' +
        '<span class="prod-code">' + esc(p.sku) + (p.fixed ? ' · 70 pcs' : '') + '</span>' +
        '<span class="prod-price">' + fmtRate(p.price) + '<span>/' + esc(unit) + '</span></span>' +
        status +
        '</span>' +
        '</button>';
    }).join('');
  }

  /* ── CATEGORY TOGGLE (NFC / RFID) ─────────────────────────── */
  function setCategory(cat) {
    if (cat === activeCategory) return;
    activeCategory = cat;

    var toggle = $('catToggle');
    toggle.classList.toggle('rfid-active', cat === 'rfid');
    Array.prototype.forEach.call(toggle.querySelectorAll('.cat-tab'), function (btn) {
      var isActive = btn.dataset.cat === cat;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    var grid = $('productGrid');
    grid.classList.add('switching');
    setTimeout(function () {
      renderGrid();
      grid.classList.remove('switching');
    }, 180);
  }

  /* ── SELECTED ITEMS (quantity rows) ───────────────────────── */
  function renderSelectedItems() {
    var section = $('selectedSection');
    var hint = $('emptyHint');
    var container = $('selectedItems');

    if (selectedIds.length === 0) {
      section.style.display = 'none';
      hint.style.display = 'block';
      return;
    }
    section.style.display = 'block';
    hint.style.display = 'none';

    container.innerHTML = selectedIds.map(function (id) {
      var p = CATALOG.byId(id);
      var qty = p.fixed ? 1 : (quantities[id] || 0);
      var subtotal = p.price * qty;
      var moq = CATALOG.moqFor(p);
      var unit = p.unitLabel || p.unit || 'pc';

      var cap = capFor(p);
      var qtyCtrl = p.fixed
        ? '<span class="fixed-qty-label">Fixed · 1 kit</span>'
        : '<button type="button" class="qty-btn" data-act="dec" data-id="' + esc(id) +
          '" aria-label="Decrease quantity">&minus;</button>' +
          '<input class="qty-input" type="number" min="' + moq + '"' + (cap !== Infinity ? ' max="' + cap + '"' : '') +
          ' step="1" value="' + qty +
          '" id="qty-' + esc(id) + '" data-id="' + esc(id) + '" aria-label="Quantity for ' + esc(p.name) + '">' +
          '<button type="button" class="qty-btn" data-act="inc" data-id="' + esc(id) +
          '" aria-label="Increase quantity">+</button>';

      return '' +
        '<div class="item-row' + (p.fixed ? ' bundle-row' : '') + '" id="row-' + esc(id) + '">' +
        thumb(p, 'item-thumb') +
        '<div class="item-label">' +
        '<div class="iname">' + esc(p.name) + '</div>' +
        '<div class="iprice">' + (p.fixed
          ? fmtRate(p.price) + '/kit · ' + esc(p.fixedLabel)
          : fmtRate(p.price) + '/' + esc(unit) + ' · ' + esc(p.sku)) + '</div>' +
        '<div class="isplit" id="split-' + esc(id) + '">' + esc(splitText(p, qty)) + '</div>' +
        (cap !== Infinity && !p.fixed ? '<div class="icap">Max ' + fmtNum(cap) + ' available</div>' : '') +
        '</div>' +
        '<div class="qty-ctrl">' + qtyCtrl + '</div>' +
        '<div class="item-total" id="total-' + esc(id) + '">' +
        (subtotal > 0 ? fmt(subtotal) : '—') + '</div>' +
        '<button type="button" class="item-remove" data-act="remove" data-id="' + esc(id) +
        '" aria-label="Remove ' + esc(p.name) + '">' +
        '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" ' +
        'stroke-width="1.6" stroke-linecap="round"/></svg></button>' +
        '</div>';
    }).join('');
    renderGroupNote();
  }

  /* Lines sharing a moqGroup must also total GROUP_MOQ together (no product uses a group today). */
  function groupShortfall() {
    var q = {};
    selectedIds.forEach(function (id) { q[id] = quantities[id] || 0; });
    return CATALOG.groupShortfall(q);
  }
  function renderGroupNote() {
    var old = $('groupMoqNote'), g = groupShortfall();
    if (old) old.remove();
    if (!g) return;
    var note = document.createElement('div');
    note.id = 'groupMoqNote'; note.setAttribute('role', 'alert');
    note.style.cssText = 'margin:10px 0;padding:10px 12px;border-radius:8px;background:#FFF4E5;color:#7A4A00;font-size:14px';
    note.textContent = 'These products need a minimum of ' + g.min + ' pieces in total across these items (you have ' + g.have + '). Add ' + (g.min - g.have) + ' more to continue.';
    $('selectedItems').appendChild(note);
  }

  /* ── SELECTION ────────────────────────────────────────────── */
  function toggleProduct(id) {
    var i = selectedIds.indexOf(id);
    if (i > -1) {
      selectedIds.splice(i, 1);
      delete quantities[id];
    } else {
      var p = CATALOG.byId(id);
      if (!p) return;
      selectedIds.push(id);
      if (!p.fixed && !quantities[id]) quantities[id] = CATALOG.moqFor(p);
    }
    renderGrid();
    renderSelectedItems();
    calculateQuote();
    syncCart();
  }

  function addProduct(id) {
    var p = CATALOG.byId(id);
    if (!p || selectedIds.indexOf(id) > -1) return;
    selectedIds.push(id);
    if (!p.fixed) quantities[id] = CATALOG.moqFor(p);
    if (p.category !== activeCategory) setCategory(p.category);
  }

  /* ── QUANTITY ─────────────────────────────────────────────── */
  function adjustQty(id, delta) {
    var p = CATALOG.byId(id);
    var moq = CATALOG.moqFor(p);
    var step = p.step || (moq >= 10 ? 10 : 1);
    var current = quantities[id] || moq;
    quantities[id] = Math.max(moq, clampQty(p, current + delta * step));
    var inp = $('qty-' + id);
    if (inp) inp.value = quantities[id];
    updateItemTotal(id);
    calculateQuote();
    syncCart();
  }

  function setQty(id, val) {
    // Allow free typing (multi-digit entry), but never go negative.
    var parsed = parseInt(val, 10);
    quantities[id] = isNaN(parsed) ? 0 : clampQty(CATALOG.byId(id), Math.max(0, parsed));
    if (!isNaN(parsed) && String(quantities[id]) !== String(val).trim()) {
      var inp = $('qty-' + id);
      if (inp) inp.value = quantities[id];
    }
    updateItemTotal(id);
    calculateQuote();
    syncCart();
  }

  function enforceMoq(id) {
    // Snap back up to the MOQ once the user leaves the field.
    var moq = CATALOG.moqFor(CATALOG.byId(id));
    if ((quantities[id] || 0) < moq) {
      quantities[id] = moq;
      var inp = $('qty-' + id);
      if (inp) inp.value = moq;
      updateItemTotal(id);
      calculateQuote();
      syncCart();
    }
  }

  function updateItemTotal(id) {
    var p = CATALOG.byId(id);
    var qty = p.fixed ? 1 : (quantities[id] || 0);
    var el = $('total-' + id);
    if (el) el.textContent = qty > 0 ? fmt(p.price * qty) : '—';
    var sp = $('split-' + id);
    if (sp) sp.textContent = splitText(p, qty);
  }

  /* ── PINCODE LOOKUP ───────────────────────────────────────── */
  function checkPincodeLength(val) {
    var clean = val.replace(/[^0-9]/g, '');
    if (clean.length === 6) { fetchLocationData(clean); return; }
    fetchedCity = ''; fetchedState = '';
    $('customerState').value = '';
    hideStateFallback(); $('locationDisplay').hidden = false;
    resetLocation('Auto-filled from pincode');
    $('pincodeLoader').style.display = 'none';
    calculateQuote();
  }

  /* If the pincode service is down the delivery state cannot be looked up, and shipping depends on it. Rather than block the order, a state
     dropdown appears and the customer picks theirs. Hidden again as soon as the pincode changes or a lookup succeeds. */
  function hideStateFallback() { var f = $('stateFallback'); if (f) { f.hidden = true; f.value = ''; } }
  function showStateFallback() {
    var f = $('stateFallback'); if (!f) return;
    f.hidden = false; $('locationDisplay').hidden = true;
  }
  $('stateFallback').addEventListener('change', function () {
    fetchedCity = ''; fetchedState = this.value;
    $('customerState').value = this.value;
    setFieldError('customerPincode', '');
    var note = $('pincodeLoader'); note.className = 'field-note is-ok'; note.style.display = this.value ? 'block' : 'none'; note.textContent = this.value ? 'Delivering to ' + this.value : '';
    calculateQuote();
  });

  function resetLocation(text) {
    var locDisplay = $('locationDisplay');
    var locText = $('locationText');
    locDisplay.classList.remove('filled');
    locText.className = 'location-placeholder';
    locText.textContent = text;
  }

  function fetchLocationData(pincode) {
    var loader = $('pincodeLoader');
    loader.style.display = 'block';
    loader.className = 'field-note';
    loader.textContent = 'Looking up pincode…';
    resetLocation('Looking up…');

    fetch('https://api.postalpincode.in/pincode/' + pincode)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data && data[0] && data[0].Status === 'Success') {
          var po = data[0].PostOffice[0];
          fetchedCity = po.District;
          fetchedState = po.State;
          $('customerState').value = fetchedState;
          hideStateFallback(); $('locationDisplay').hidden = false;

          var locDisplay = $('locationDisplay');
          var locText = $('locationText');
          locDisplay.classList.add('filled');
          locText.className = '';
          locText.innerHTML = '<span class="location-city">' + esc(fetchedCity) + '</span>' +
            '<span class="location-state">' + esc(fetchedState) + '</span>';

          loader.className = 'field-note is-ok';
          loader.textContent = fetchedCity + ', ' + fetchedState;
          setTimeout(function () { loader.style.display = 'none'; }, 2000);
        } else {
          loader.className = 'field-note is-error';
          loader.textContent = 'That pincode does not look valid. Please check it.';
          resetLocation('Auto-filled from pincode');
          $('customerState').value = '';
          fetchedCity = ''; fetchedState = '';
        }
        calculateQuote();
      })
      .catch(function () {
        loader.className = 'field-note is-error';
        loader.textContent = 'We could not look up this pincode right now. Please choose your state.';
        resetLocation('Auto-filled from pincode');
        showStateFallback();
        calculateQuote();
      });
  }

  /* ── MEMBER QUOTE (server-priced; members only) ───────────────
     One status check per page view; quotes are fetched only for active members, debounced, and only re-render when the
     server answers for the cart currently on screen. Any failure leaves the guest estimate (checkout re-prices anyway). */
  var MQ = { member: false, key: '', data: null, pts: null, timer: null, redeem: 0, items: '', err: '', add: false, offer: null, dispatch: null };
  /* Rewards points are spent on online payments only (Razorpay / PayU): offline UPI / bank / WhatsApp orders are priced without them. */
  function onlinePay() { var t = document.querySelector('.pay-tab.active'), k = t && t.getAttribute('data-paytab'); return k === 'razorpay' || k === 'payu'; }
  /* Membership bought in this checkout: only on online payments, only when the server says this customer is eligible. The browser just asks;
     the server adds the fee and prices the cart as a member would pay. */
  function effAdd() { return !!(MQ.add && onlinePay() && MQ.offer && MQ.offer.state === 'eligible'); }
  window.NTAGZ_MEMBERSHIP = function () { return effAdd() ? 'add' : undefined; };
  function effRedeem() { return MQ.redeem > 0 && onlinePay() && !effAdd() ? MQ.redeem : 0; }
  window.NTAGZ_REDEEM = effRedeem; /* read by the payment buttons in order.html; the server re-prices and decides how many points are allowed */
  function memberQuoteFor(lineItems, state) {
    if (!MQ || !MQ.member || !lineItems.length) return null;
    var items = lineItems.map(function (li) { return { id: li.p.id, qty: li.qty }; });
    var ik = JSON.stringify(items);
    if (MQ.items !== ik) { MQ.items = ik; MQ.redeem = 0; MQ.err = ''; } /* the cart changed: any points choice is void */
    var pin = /^\d{6}$/.test(String($('customerPincode').value || '').trim()) ? String($('customerPincode').value).trim() : '';
    var rd = effRedeem(), add = effAdd(), key = JSON.stringify([items, state, rd, add, pin]);
    if (MQ.key === key) return MQ.data;
    clearTimeout(MQ.timer);
    MQ.timer = setTimeout(function () {
      var body = { items: items, state: state, offer: true }; if (rd > 0) body.redeemPoints = rd; if (add) body.membership = 'add'; if (pin) body.pincode = pin;
      fetch('/api/quote', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (r) { return r.json().catch(function () { return null; }).then(function (d) { return { r: r, d: d }; }); })
        .then(function (x) {
          if (x.r.status === 409 && rd > 0 && x.d && x.d.error) { MQ.redeem = 0; MQ.err = String(x.d.error); calculateQuote(); return; } /* server refused: show its words, re-quote without points */
          if (add && !x.r.ok) { MQ.add = false; MQ.err = x.d && x.d.error ? String(x.d.error) : 'Membership could not be added.'; MQ.key = ''; calculateQuote(); return; } /* e.g. signed out, already a member */
          var d = x.r.ok ? x.d : null;
          MQ.key = key; MQ.data = d && d.you ? d.you : null; MQ.pts = d && d.points ? d.points : null; MQ.offer = d && d.membershipOffer ? d.membershipOffer : null; MQ.dispatch = d && d.dispatch ? d.dispatch : null; calculateQuote();
        })
        .catch(function () { });
    }, 350);
    return null;
  }
  /* Points control: only what the server returned is displayed; nothing is priced here. */
  function renderPoints(mq) {
    var box = $('ptsBox'), p = MQ.pts;
    if (!box) return;
    if (!MQ.member || !p || !mq) { box.hidden = true; return; }
    box.hidden = false;
    var online = onlinePay(), can = p.available >= p.minRedeem, usable = p.maxUsable >= p.minRedeem;
    $('ptsAvail').textContent = fmtNum(p.available) + ' points available (worth ' + fmtRate(p.available * p.valuePaise / 100) + ')';
    $('ptsControl').hidden = !can;
    var on = MQ.redeem > 0 && online;
    $('ptsUse').checked = on; $('ptsUse').disabled = !online || (!usable && !on);
    $('ptsAmtRow').hidden = !on;
    if (on) { var n = $('ptsNum'); n.min = p.minRedeem; n.max = Math.max(p.maxUsable, p.redeemed || 0); n.value = p.redeemed || MQ.redeem; }
    var msg = MQ.err || '';
    if (!msg && can && !online) msg = 'Points can be used with Razorpay or PayU payments. Choose one of them to use your points.';
    else if (!msg && !can) msg = 'You can use points once you have ' + fmtNum(p.minRedeem) + ' or more (each point is worth ' + fmtRate(p.valuePaise / 100) + ').';
    else if (!msg && can && online && !usable) msg = p.note || ('This order can use at most ' + fmtNum(p.maxUsable) + ' points; the minimum is ' + fmtNum(p.minRedeem) + '.');
    else if (!msg && on && p.redeemed > 0) msg = (p.note ? p.note + ' ' : '') + 'Using ' + fmtNum(p.redeemed) + ' points takes ' + fmtRate(p.discountPaise / 100) + ' off. Up to ' + fmtNum(p.maxUsable) + ' points can be used on this order.';
    else if (!msg && can && online) msg = 'Up to ' + fmtNum(p.maxUsable) + ' points can be used on this order (' + p.maxRedeemPct + '% of its eligible value at most).';
    var note = $('ptsNote'); note.textContent = msg; note.className = 'pts-note' + (MQ.err ? ' err' : '');
    var earn = $('ptsEarn');
    earn.hidden = !(p.willEarn > 0);
    earn.textContent = p.willEarn > 0 ? 'You’ll earn about ' + fmtNum(p.willEarn) + ' points on this order' + (p.earnOn === 'delivered' ? ' once it is delivered.' : ' once payment is confirmed.') : '';
  }
  /* Membership is offered inside the Grand Total: the customer picks the total with or without it. Every number is the server's from the same quote. */
  function track(name) { try { if (window.NZ_ANALYTICS && window.NZ_ANALYTICS.track) window.NZ_ANALYTICS.track(name); } catch (e) { /* analytics never blocks checkout */ } }
  function renderGrandMem(mq) {
    var box = $('memGt'), o = MQ.offer;
    if (!box) return;
    var added = !!(mq && mq.membershipFeePaise > 0);
    if (!MQ.member || !o || (o.state !== 'eligible' && o.state !== 'login_required')) { box.hidden = true; return; }
    var mk = function (tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
    var term = o.durationDays === 365 ? 'year' : o.durationDays + ' days';
    /* Only offer the with/without choice when joining makes today's total lower (the server's show flag). Otherwise one quiet line,
       so nobody is offered a "with membership" total that costs more. A customer who already added it still sees the choice, to remove it. */
    if (!o.show && !added) {
      if (!(o.savingsPaise > 0)) { box.hidden = true; return; }
      box.hidden = false;
      while (box.firstChild) box.removeChild(box.firstChild);
      var q = mk('p', 'qgt-mem-terms qgt-mem-quiet', 'Ntagz Rewards members pay less on eligible products (' + fmt(o.feePaise / 100) + ' / ' + term + '). On this order that saves ' + fmt(o.savingsPaise / 100) + ', less than the fee, so it isn’t added.'
        + (o.welcomeCreditOfferPaise > 0 && o.welcomeCreditMinPaise > 0 ? ' Join with an order of ' + fmt(o.welcomeCreditMinPaise / 100) + ' or more before GST and ' + fmt(o.welcomeCreditOfferPaise / 100) + ' comes off the fee.' : '') + ' ');
      var more = mk('a', '', 'How membership works'); more.href = '/membership/'; q.appendChild(more);
      box.appendChild(q);
      return;
    }
    box.hidden = false;
    if (!MQ.shownLogged) { MQ.shownLogged = true; track('membership_offer_shown'); }
    while (box.firstChild) box.removeChild(box.firstChild);
    var head = mk('div', 'qgt-mem-head'); head.appendChild(mk('strong', '', 'Ntagz Rewards Membership')); head.appendChild(mk('span', '', fmt(o.feePaise / 100) + ' / ' + term));
    box.appendChild(head);
    var login = o.state === 'login_required', canAdd = o.state === 'eligible' && onlinePay();
    function opt(id, label, paise, sel) {
      var b = mk('button', 'qgt-opt' + (sel ? ' sel' : '')); b.type = 'button'; b.id = id;
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', sel ? 'true' : 'false');
      b.appendChild(mk('span', 'qgt-opt-lbl', label));
      b.appendChild(mk('span', 'qgt-opt-amt', fmt(paise)));
      return b;
    }
    var no = opt('qgtNo', 'Without membership', o.withoutPaise / 100, !added);
    var yes = opt('qgtYes', 'With membership', o.withPaise / 100, added);
    no.onclick = function () { if (added) track('membership_offer_declined'); MQ.err = ''; MQ.add = false; calculateQuote(); };
    if (login) yes.onclick = function () { location.href = '/account/login.html?next=' + encodeURIComponent('/order.html'); };
    else if (canAdd) yes.onclick = function () { track('membership_offer_added'); MQ.err = ''; MQ.add = true; MQ.redeem = 0; calculateQuote(); };
    else yes.onclick = function () {
      track('membership_offer_added'); MQ.err = ''; MQ.add = true; MQ.redeem = 0;
      if (!onlinePay()) switchPayTab('razorpay'); /* membership is charged through the online gateway: switch so the selection takes effect */
      calculateQuote();
    };
    var opts = mk('div', 'qgt-opts'); opts.setAttribute('role', 'radiogroup'); opts.setAttribute('aria-label', 'Grand total with or without membership');
    opts.appendChild(no); opts.appendChild(yes); box.appendChild(opts);
    var net = o.netPaise;
    box.appendChild(mk('p', 'qgt-mem-net' + (net > 0 ? ' good' : ''), net > 0 ? 'You save ' + fmt(net / 100) + ' today with membership.' : net < 0
      ? 'Membership adds ' + fmt(-net / 100) + ' to this order; it pays back if you keep buying eligible products.' : 'No difference in today’s total.'));
    if (o.welcomeCreditPaise > 0) box.appendChild(mk('p', 'qgt-mem-terms', 'Includes your ' + fmt(o.welcomeCreditPaise / 100) + ' welcome credit, taken off the ' + fmt(o.feePaise / 100) + ' fee.'));
    box.appendChild(mk('p', 'qgt-mem-terms', login ? 'Sign in to add membership.' : !canAdd ? 'Picking "With membership" switches to Razorpay, where the fee is charged; member prices then apply for ' + (o.durationDays === 365 ? '1 year' : o.durationDays + ' days') + ' after payment is confirmed.' : 'Member prices on eligible products for ' + (o.durationDays === 365 ? '1 year' : o.durationDays + ' days') + ' after payment is confirmed. Optional.'));
  }
  /* Build-time promise, from the server's working-day calendar. Every order is made to order; a member's is priority. No rupee value. */
  function fmtWD(n) { return n === 1 ? '1 working day' : n + ' working days'; }
  function fmtShortDate(iso) { try { return iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''; } catch (e) { return ''; } }
  function fmtRange(r) { if (!r || !r.from || !r.to) return ''; var f = fmtShortDate(r.from), t = fmtShortDate(r.to); return f === t ? f : f + '–' + t; }
  function renderBuild() {
    var box = $('qgtBuild'); if (!box) return;
    var d = MQ.dispatch;
    if (!d || !d.standardDays) { box.hidden = true; return; }
    var added = !!(MQ.data && MQ.data.membershipFeePaise > 0);
    var days = added && d.memberDays != null ? d.memberDays : d.standardDays;
    var date = fmtShortDate(added ? d.memberDate : d.standardDate);
    var del = d.delivery ? (added ? d.delivery.member : d.delivery.standard) : null;
    var range = fmtRange(del);
    box.hidden = false;
    box.className = 'qgt-build' + (added ? ' is-member' : '');
    box.textContent = 'Dispatches in about ' + fmtWD(days) + (date ? ' (est. ' + date + ')' : '') + ', once payment is confirmed.'
      + (range ? (added ? ' Priority courier: delivery est. ' + range + '.' : ' Delivery est. ' + range + '.') : '');
  }
  (function () {
    var use = $('ptsUse'), num = $('ptsNum'), max = $('ptsMax'); if (!use) return;
    use.addEventListener('change', function () { MQ.err = ''; MQ.redeem = use.checked && MQ.pts ? Math.max(MQ.pts.maxUsable, 0) : 0; calculateQuote(); });
    num.addEventListener('change', function () {
      MQ.err = ''; var p = MQ.pts, v = parseInt(num.value, 10);
      MQ.redeem = p && v > 0 ? Math.min(Math.max(v, p.minRedeem), Math.max(p.maxUsable, p.minRedeem)) : 0; calculateQuote();
    });
    max.addEventListener('click', function () { MQ.err = ''; if (MQ.pts) MQ.redeem = MQ.pts.maxUsable; calculateQuote(); });
  })();
  fetch('/api/membership/status', { credentials: 'same-origin' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      /* Price benefits: a paid membership and/or a spending-tier discount. Either way the server quotes this exact cart. */
      if (d && ((d.membership && d.membership.active) || (d.tier && d.tier.discountPct > 0))) { MQ.member = true; calculateQuote(); return; }
      /* Anyone else only needs a server quote when a cart milestone reward is running (public list, cached by the browser). */
      return fetch('/api/rewards/tiers', { credentials: 'omit' }).then(function (r) { return r.ok ? r.json() : null; })
        .then(function (t) { if (t && ((t.milestones && t.milestones.length) || t.checkoutOffer)) { MQ.member = true; calculateQuote(); } });
    })
    .catch(function () { });

  /* ── MAIN CALCULATION ─────────────────────────────────────── */
  var waBase = '';
  var BANK_TRANSFER_ABOVE = 5000; /* ₹, grand total: bank transfer is offered only above this */
  function calculateQuote() {
    renderGroupNote();
    // GST is mandatory on every order — always applied.
    var includeGst = true;

    var cName = sanitize($('customerName').value, 60) || '—';
    var cNumber = sanitize($('customerNumber').value, 20) || '—';
    var cAddress = sanitize($('customerAddress').value, 120) || '—';
    var cPincode = $('customerPincode').value.trim() || '—';
    var cGST = $('customerGST').value.trim().toUpperCase();
    var cState = $('customerState').value || '';

    /* The customer's details are typed straight into the Bill To fields of this card, so there is nothing to copy across. */

    /* Line items. Products flagged `allInclusive` are priced with GST
       + shipping already absorbed — GST/shipping are only computed on
       the regular lines below. */
    var lineItems = [];
    var totalSubtotal = 0, totalDiscount = 0, totalPieces = 0;
    var allIncNet = 0, regNet = 0, hasAllInc = false;

    selectedIds.forEach(function (id) {
      var p = CATALOG.byId(id);
      var qty = p.fixed ? 1 : (quantities[id] || 0);
      if (qty <= 0) return;
      var disc = CATALOG.discountFor(p, qty);
      var sub = p.price * qty;
      var discAmt = sub * disc / 100;
      var net = sub - discAmt;
      if (p.allInclusive) { allIncNet += net; hasAllInc = true; }
      else { regNet += net; }
      lineItems.push({ p: p, qty: qty, sub: sub, disc: disc, discAmt: discAmt, net: net });
      totalSubtotal += sub;
      totalDiscount += discAmt;
      totalPieces += qty * (p.packSize || 1) * (p.fixed ? p.fixedQty : 1);
    });

    var netValue = totalSubtotal - totalDiscount;

    /* Shipping — included in the price of all-inclusive products. */
    var shippingCharge = 0;
    var pillEl = $('shippingInfoPill');
    if (hasAllInc) {
      shippingCharge = 0;
      pillEl.style.display = (cState !== '') ? 'inline-flex' : 'none';
      pillEl.className = 'shipping-info-pill';
      pillEl.textContent = 'Shipping included in price';
    } else if (cState !== '') {
      var isHome = cState === SHIP.homeState;
      if (netValue >= SHIP.freeAbove) {
        shippingCharge = 0;
        pillEl.style.display = 'inline-flex';
        pillEl.className = 'shipping-info-pill';
        pillEl.textContent = 'Free shipping applied to this order';
      } else {
        shippingCharge = isHome ? SHIP.homeStateRate : SHIP.restOfIndiaRate;
        pillEl.style.display = 'inline-flex';
        pillEl.className = 'shipping-info-pill paid';
        pillEl.textContent = isHome
          ? SHIP.homeState + ' flat rate: ' + fmt(SHIP.homeStateRate)
          : 'Rest of India: ' + fmt(SHIP.restOfIndiaRate);
      }
    } else {
      pillEl.style.display = 'none';
    }

    /* GST — 18% on the regular lines only; all-inclusive lines carry it. */
    var gstAmount = includeGst ? Math.round(regNet * 0.18) : 0;
    var cgst = includeGst ? Math.round(regNet * 0.09) : 0;
    var sgst = includeGst ? Math.round(regNet * 0.09) : 0;
    var grandTotal = regNet + gstAmount + allIncNet + shippingCharge;

    /* Member prices. Only the server knows whether this customer is an active member, so for members the quote shows the
       server's numbers for this exact cart: the same amount checkout will charge. Guests keep the local estimate. */
    var memberOff = 0, rewardOff = 0, pointsOff = 0, mq = memberQuoteFor(lineItems, cState);
    if (mq && (mq.member || mq.campaign || mq.membershipFeePaise)) {
      memberOff = mq.memberDiscount;
      rewardOff = mq.campaign && mq.campaign.type === 'percent_off' ? mq.campaignDiscountPaise / 100 : 0;
      pointsOff = (mq.pointsDiscountPaise || 0) / 100;
      netValue = Math.round((netValue - memberOff - rewardOff - pointsOff) * 100) / 100;
      gstAmount = mq.gst; cgst = Math.round(mq.gst / 2); sgst = mq.gst - cgst;
      if (mq.shipping !== shippingCharge && cState !== '') {
        pillEl.className = mq.shipping === 0 ? 'shipping-info-pill' : 'shipping-info-pill paid';
        pillEl.textContent = mq.shipping === 0 ? 'Free shipping applied to this order' : 'Shipping: ' + fmt(mq.shipping);
      }
      shippingCharge = mq.shipping;
      grandTotal = mq.amount;
    }
    var mRow = $('memberDiscountRow');
    if (!mRow) {
      mRow = document.createElement('div'); mRow.id = 'memberDiscountRow'; mRow.className = 'qt-line discount';
      mRow.innerHTML = '<span class="qt-label">Member Discount</span><span class="qt-val" id="outMemberDiscount"></span>';
      var dl = $('outDiscountAmt').parentNode; dl.parentNode.insertBefore(mRow, dl.nextSibling);
    }
    mRow.style.display = memberOff > 0 ? 'flex' : 'none';
    $('outMemberDiscount').textContent = '− ' + fmt(memberOff);
    var src = {}; (mq && mq.lines || []).forEach(function (l) { if (l.source) src[l.source] = 1; });
    mRow.firstChild.textContent = src.both || (src.tier && src.membership) ? 'Member + Rewards Discount' : src.tier ? 'Rewards Tier Discount' : 'Member Discount';
    /* Cart milestone reward: shown on its own line; free shipping appears in the shipping row below. */
    var rRow = $('rewardRow');
    if (!rRow) {
      rRow = document.createElement('div'); rRow.id = 'rewardRow'; rRow.className = 'qt-line discount';
      rRow.innerHTML = '<span class="qt-label" id="rewardLabel">Reward</span><span class="qt-val" id="outReward"></span>';
      mRow.parentNode.insertBefore(rRow, mRow.nextSibling);
    }
    rRow.style.display = mq && mq.campaign ? 'flex' : 'none';
    if (mq && mq.campaign) {
      $('rewardLabel').textContent = 'Reward: ' + mq.campaign.name;
      $('outReward').textContent = mq.campaign.type === 'percent_off' ? '− ' + fmt(rewardOff) : 'Free shipping';
    }

    /* Rewards points redeemed (server-confirmed), taken off after every other discount. */
    var pRow = $('pointsRow');
    if (!pRow) {
      pRow = document.createElement('div'); pRow.id = 'pointsRow'; pRow.className = 'qt-line discount';
      pRow.innerHTML = '<span class="qt-label" id="pointsLabel">Rewards points</span><span class="qt-val" id="outPoints"></span>';
      rRow.parentNode.insertBefore(pRow, rRow.nextSibling);
    }
    pRow.style.display = mq && mq.pointsRedeemed > 0 ? 'flex' : 'none';
    if (mq && mq.pointsRedeemed > 0) { $('pointsLabel').textContent = 'Rewards points (' + fmtNum(mq.pointsRedeemed) + ')'; $('outPoints').textContent = '− ' + fmtRate(pointsOff); }
    /* Membership fee: its own line, outside every discount; the server's total above already includes it. */
    var fRow = $('membershipFeeRow');
    if (!fRow) {
      fRow = document.createElement('div'); fRow.id = 'membershipFeeRow'; fRow.className = 'qt-line';
      fRow.innerHTML = '<span class="qt-label">Ntagz membership</span><span class="qt-val" id="outMembershipFee"></span>';
      pRow.parentNode.insertBefore(fRow, pRow.nextSibling);
    }
    fRow.style.display = mq && mq.membershipFeePaise > 0 ? 'flex' : 'none';
    if (mq && mq.membershipFeePaise > 0) $('outMembershipFee').textContent = '+ ' + fmt(mq.membershipFeePaise / 100);
    /* Welcome credit: comes off the membership fee on a first-time member's joining order (server-decided, already in the total). */
    var wRow = $('welcomeCreditRow');
    if (!wRow) {
      wRow = document.createElement('div'); wRow.id = 'welcomeCreditRow'; wRow.className = 'qt-line discount';
      wRow.innerHTML = '<span class="qt-label">Welcome credit</span><span class="qt-val" id="outWelcomeCredit"></span>';
      fRow.parentNode.insertBefore(wRow, fRow.nextSibling);
    }
    var wc = mq && mq.membershipFeePaise > 0 ? (mq.welcomeCreditPaise || 0) : 0;
    wRow.style.display = wc > 0 ? 'flex' : 'none';
    if (wc > 0) $('outWelcomeCredit').textContent = '− ' + fmt(wc / 100);
    renderPoints(mq);
    renderGrandMem(mq);
    renderBuild();

    $('outSubtotal').textContent = fmt(totalSubtotal);
    $('outDiscountAmt').textContent = totalDiscount > 0 ? '− ' + fmt(totalDiscount) : '₹0';
    $('outNet').textContent = fmt(netValue);
    $('outTotal').textContent = fmtNum(grandTotal);

    /* Bank transfer is for larger orders. If the total drops while it is selected, go back to Razorpay; members are re-quoted
       because points and membership apply to online payments only. */
    $('tabBank').hidden = !(grandTotal > BANK_TRANSFER_ABOVE);
    if ($('tabBank').hidden && $('tabBank').classList.contains('active')) {
      switchPayTab('razorpay');
      if (MQ.member) { calculateQuote(); return; }
    }

    /* UPI ceiling */
    var upiNotice = $('upiLimitNotice');
    if (grandTotal > 100000) {
      upiNotice.classList.add('show');
      switchPayTab('bank');
    } else {
      upiNotice.classList.remove('show');
    }

    $('bankQuoteRef').textContent = quoteNum;

    /* Pre-order note: ready lines ship now, pre-order parts later (no promise beyond the admin's message). */
    var note = $('preorderNote');
    if (!note) {
      note = document.createElement('p');
      note.id = 'preorderNote'; note.className = 'preorder-note';
      var gt = document.querySelector('.qc-grand-total');
      if (gt && gt.parentNode) gt.parentNode.insertBefore(note, gt);
    }
    var anyPre = false, anyReady = false;
    lineItems.forEach(function (li) {
      var pre = preOf(li.p);
      if (pre && li.qty > pre.ready_qty) anyPre = true;
      if (!pre || pre.ready_qty > 0) anyReady = true;
    });
    note.hidden = !anyPre;
    note.textContent = anyPre
      ? (anyReady ? 'Ready items ship now; pre-order items are dispatched later, as per their pre-order message.'
                  : 'Pre-order items are dispatched later, as per their pre-order message.')
      : '';

    /* Shipping row */
    var shRow = $('shippingRow');
    var outSh = $('outShipping');
    if (cState !== '') {
      shRow.style.display = 'flex';
      outSh.textContent = shippingCharge === 0 ? 'Free' : '+ ' + fmt(shippingCharge);
      shRow.className = shippingCharge === 0 ? 'qt-line shipping-free' : 'qt-line';
    } else if (lineItems.length && !hasAllInc) {
      /* No state yet: say what shipping will be, so it isn't a surprise at checkout. */
      shRow.style.display = 'flex';
      outSh.textContent = netValue >= SHIP.freeAbove ? 'Free'
        : fmt(SHIP.homeStateRate) + ' in ' + SHIP.homeState + ', ' + fmt(SHIP.restOfIndiaRate) + ' elsewhere';
      shRow.className = netValue >= SHIP.freeAbove ? 'qt-line shipping-free' : 'qt-line';
    } else {
      shRow.style.display = 'none';
    }

    /* GST rows */
    var gstRow = $('gstRow');
    var gstBreakdown = $('gstBreakdown');
    if (includeGst && regNet > 0) {
      gstRow.style.display = 'flex';
      $('outGst').textContent = '+ ' + fmt(gstAmount);
      $('outCgst').textContent = fmt(cgst);
      $('outSgst').textContent = fmt(sgst);
      gstBreakdown.classList.add('visible');
    } else {
      gstRow.style.display = 'none';
      gstBreakdown.classList.remove('visible');
    }

    /* Items table */
    var wrap = $('itemsTableWrap');
    if (lineItems.length === 0) {
      wrap.innerHTML = '<div class="qc-items-empty">No products selected yet.</div>';
    } else {
      wrap.innerHTML = '' +
        '<table class="q-items-table">' +
        '<thead><tr><th scope="col">Product</th><th scope="col">Qty</th>' +
        '<th scope="col">Rate</th><th scope="col">Amount</th></tr></thead><tbody>' +
        lineItems.map(function (li) {
          var unit = li.p.unitLabel || li.p.unit || 'pc';
          var sub = li.p.fixed
            ? esc(li.p.fixedLabel)
            : esc(li.p.sku) +
              (li.p.allInclusive ? ' · incl. GST &amp; shipping' : '') +
              (li.disc > 0
                ? ' · <span class="td-off">' + li.disc + '% off</span>' : '');
          return '<tr>' +
            '<td><div class="td-product">' + thumb(li.p, 'td-thumb') +
            '<div><div class="td-name">' + esc(li.p.name) + '</div>' +
            '<div class="td-sub">' + sub + '</div></div></div></td>' +
            '<td>' + (li.p.fixed ? '1 kit' : fmtNum(li.qty) + ' ' + CATALOG.unitLabel(li.p, li.qty)) + '</td>' +
            '<td>' + fmtRate(li.p.price) + '/' + esc(unit) + '</td>' +
            '<td>' + fmt(li.net) + '</td>' +
            '</tr>';
        }).join('') +
        '</tbody></table>';
    }

    /* UPI intent + QR */
    var upiVpa = 'mayatchavan@axl';
    var merchant = 'Sanjivani Chavan';
    var upiNote = ('ntagz ' + quoteNum).substring(0, 50);
    var upiParams = new URLSearchParams({
      pa: upiVpa, pn: merchant, am: grandTotal.toFixed(2), cu: 'INR', tn: upiNote
    });
    var upiString = 'upi://pay?' + upiParams.toString();
    $('upiLink').href = upiString;
    qrcodeContainer.clear();
    if (grandTotal > 0) qrcodeContainer.makeCode(upiString);

    /* WhatsApp handoff */
    var itemLines = lineItems.map(function (li) {
      var qtyTxt = li.p.fixed
        ? '1 kit (70 pcs)'
        : fmtNum(li.qty) + ' ' + CATALOG.unitLabel(li.p, li.qty);
      var unit = li.p.unitLabel || li.p.unit || 'pc';
      return '- ' + li.p.name + ' (' + li.p.sku + ') x ' + qtyTxt +
        ' @ ' + fmtRate(li.p.price) + '/' + unit +
        (li.p.allInclusive ? ' [GST & ship incl.]' : '') +
        (li.disc > 0 ? ' [-' + li.disc + '%]' : '') + ' = ' + fmt(li.net);
    }).join('\n');

    var gstLine;
    if (hasAllInc && regNet === 0) {
      gstLine = 'GST & Shipping: included in price';
    } else if (includeGst) {
      gstLine = 'GST (18%): + ' + fmt(gstAmount) + '\n  CGST (9%): ' + fmt(cgst) + '\n  SGST (9%): ' + fmt(sgst);
    } else {
      gstLine = 'GST: Not applied';
    }

    var waMsg = 'Hello,\n\n' +
      'I would like to proceed with the following bulk order quotation.\n\n' +
      'QUOTATION REF: ' + quoteNum + '\n' +
      'DATE: ' + fmtDate(now) + '\n\n' +
      'CUSTOMER DETAILS\n' +
      'Name: ' + cName + '\n' +
      'Phone: ' + cNumber + '\n' +
      'Address: ' + cAddress + '\n' +
      'Pincode: ' + cPincode + '\n' +
      'State: ' + (cState || '—') +
      (cGST.length >= 15 ? '\nGST Number: ' + cGST : '') + '\n\n' +
      'ORDER ITEMS\n' + (itemLines || '(no items)') + '\n\n' +
      'SUMMARY\n' +
      'Subtotal:       ' + fmt(totalSubtotal) + '\n' +
      'Bulk Discount:  - ' + fmt(totalDiscount) + '\n' +
      (memberOff > 0 ? 'Member Discount: - ' + fmt(memberOff) + '\n' : '') +
      (mq && mq.campaign ? 'Reward (' + mq.campaign.name + '): ' + (mq.campaign.type === 'percent_off' ? '- ' + fmt(rewardOff) : 'Free shipping') + '\n' : '') +
      'Net Value:      ' + fmt(netValue) + '\n' +
      'Shipping:       ' + (hasAllInc ? 'Included' : (cState ? (shippingCharge === 0 ? 'FREE' : fmt(shippingCharge)) : 'TBD')) + '\n' +
      gstLine + '\n' +
      '---------------------\n' +
      'Grand Total:    ' + fmt(grandTotal) + '\n\n';

    waBase = waMsg;
    setWaHref();
  }

  /* Payment status + next step for the WhatsApp message. Nothing is paid through this link, so the status is always PENDING
     (staff confirm it once they see the payment); UPI also asks for the payment screenshot. Rebuilt on tab switch and click. */
  function setWaHref() {
    var tab = document.querySelector('.pay-tab.active');
    var pay = tab && tab.getAttribute('data-paytab');
    var msg = waBase + 'PAYMENT STATUS: PENDING\n' +
      (pay === 'upi' ? 'Payment mode: UPI\nPlease share the UPI payment screenshot in this chat so we can confirm it.\n'
        : pay === 'bank' ? 'Payment mode: Bank transfer\n' : '') +
      '\nWebsite: https://ntagz.com\n\n' +
      'Please share the next steps for confirmation and dispatch.';
    $('waLink').href = 'https://wa.me/919960160016?text=' + encodeURIComponent(msg);
  }

  /* ── PAYMENT TABS ─────────────────────────────────────────── */
  function switchPayTab(tab) {
    $('tabUpi').classList.toggle('active', tab === 'upi');
    $('tabBank').classList.toggle('active', tab === 'bank');
    $('tabRazorpay').classList.toggle('active', tab === 'razorpay');
    $('tabPayu').classList.toggle('active', tab === 'payu');
    $('tabUpi').setAttribute('aria-selected', tab === 'upi' ? 'true' : 'false');
    $('tabBank').setAttribute('aria-selected', tab === 'bank' ? 'true' : 'false');
    $('tabRazorpay').setAttribute('aria-selected', tab === 'razorpay' ? 'true' : 'false');
    $('tabPayu').setAttribute('aria-selected', tab === 'payu' ? 'true' : 'false');
    $('panelUpi').classList.toggle('active', tab === 'upi');
    $('panelBank').classList.toggle('active', tab === 'bank');
    $('panelRazorpay').classList.toggle('active', tab === 'razorpay');
    $('panelPayu').classList.toggle('active', tab === 'payu');
  }

  /* ── COPY BANK DETAIL ─────────────────────────────────────── */
  function copyBankDetail(btn, text) {
    var done = function () {
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      setTimeout(function () { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { legacyCopy(text); done(); });
    } else {
      legacyCopy(text); done();
    }
  }

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* clipboard unavailable */ }
    document.body.removeChild(ta);
  }

  /* ── EVENT WIRING ─────────────────────────────────────────── */
  $('productGrid').addEventListener('click', function (e) {
    var card = e.target.closest('.prod-card');
    if (card) toggleProduct(card.dataset.id);
  });

  $('selectedItems').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var id = btn.dataset.id;
    if (btn.dataset.act === 'inc') adjustQty(id, 1);
    else if (btn.dataset.act === 'dec') adjustQty(id, -1);
    else if (btn.dataset.act === 'remove') toggleProduct(id);
  });

  $('selectedItems').addEventListener('input', function (e) {
    if (e.target.classList.contains('qty-input')) setQty(e.target.dataset.id, e.target.value);
  });

  $('selectedItems').addEventListener('blur', function (e) {
    if (e.target.classList.contains('qty-input')) enforceMoq(e.target.dataset.id);
  }, true);

  $('catToggle').addEventListener('click', function (e) {
    var tab = e.target.closest('.cat-tab');
    if (tab) setCategory(tab.dataset.cat);
  });

  Array.prototype.forEach.call(
    document.querySelectorAll('[data-recalc]'),
    function (el) { el.addEventListener('input', calculateQuote); }
  );

  $('customerGST').addEventListener('input', function () {
    this.value = this.value.toUpperCase();
    calculateQuote();
  });

  $('customerPincode').addEventListener('input', function () {
    checkPincodeLength(this.value);
    calculateQuote(); /* the delivery estimate follows the pincode (re-quote only fires when the pincode part of the key changes) */
  });

  /* Signed-in checkout: use verified profile + default address as editable defaults. Never make a customer wait for account data,
     never overwrite a field the customer has already touched, and never persist checkout edits back to the profile implicitly. */
  var checkoutUi = null; /* set by prefillAccountDetails; requireDetails runs outside its scope */
  (function prefillAccountDetails() {
    var status = $('savedDetailsStatus'), addressWrap = $('savedAddressWrap'), addressSelect = $('savedAddressSelect');
    var summary = $('savedCheckoutSummary'), detailsGrid = $('checkoutDetailsGrid');
    if (!status || !addressWrap || !addressSelect || !summary || !detailsGrid) return;
    var touched = Object.create(null), profile = null, addresses = [];
    var savedProfileLoaded = false, editing = false;
    ['customerName', 'customerNumber', 'customerEmail', 'customerAddress', 'customerPincode', 'customerState', 'customerGST'].forEach(function (id) {
      $(id).addEventListener('input', function () { touched[id] = true; });
      $(id).addEventListener('change', function () { touched[id] = true; });
    });
    function setIfEmpty(id, value) {
      var input = $(id), v = String(value || '').trim();
      if (!input || !v || touched[id] || input.value.trim()) return false;
      input.value = v;
      return true;
    }
    function useAddress(a, force) {
      if (!a) return;
      function put(id, value) {
        if (force) $(id).value = String(value || '').trim();
        else setIfEmpty(id, value);
      }
      put('customerName', a.name || (profile && profile.name));
      put('customerNumber', a.phone || (profile && profile.phone));
      put('customerAddress', a.line1);
      put('customerPincode', a.pincode);
      if (profile) { put('customerEmail', profile.email); put('customerGST', profile.gstin); }
      if (force || !touched.customerState && !$('customerState').value) {
        var state = String(a.state || '').trim();
        fetchedCity = a.city || ''; fetchedState = state;
        $('customerState').value = state;
        hideStateFallback(); $('locationDisplay').hidden = false;
        var loc = $('locationDisplay'); loc.classList.toggle('filled', !!state);
        $('locationText').className = state ? '' : 'location-placeholder';
        $('locationText').textContent = state ? [a.city, state].filter(Boolean).join(' · ') : 'Auto-filled from pincode';
      }
      calculateQuote();
    }
    function renderSummary() {
      var address = $('customerAddress').value.trim();
      var place = [($('locationText').textContent === 'Auto-filled from pincode' ? '' : $('locationText').textContent), $('customerPincode').value.trim() ? 'PIN ' + $('customerPincode').value.trim() : ''].filter(Boolean).join(' · ');
      var name = $('customerName').value.trim(), email = $('customerEmail').value.trim(), phone = $('customerNumber').value.trim();
      $('savedCheckoutName').textContent = name || (savedProfileLoaded ? 'Delivery details' : 'Add delivery details');
      $('savedCheckoutAddress').textContent = [address, place].filter(Boolean).join(' · ') || (savedProfileLoaded ? 'Add a delivery address' : 'Enter your contact and delivery details at checkout.');
      $('savedCheckoutContact').textContent = [email, phone].filter(Boolean).join(' · ') || (savedProfileLoaded ? profile.email : '');
      var complete = name.length >= 2 && /^\d{10}$/.test(phone.replace(/\D/g, '').slice(-10)) && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) && address.length >= 10 && /^\d{6}$/.test($('customerPincode').value.trim()) && !!$('customerState').value;
      var editButton = $('editCheckoutDetails');
      editButton.textContent = complete ? 'Change' : 'Add details';
      editButton.setAttribute('aria-expanded', 'false');
      summary.hidden = false;
      detailsGrid.hidden = true;
      status.hidden = true;
      addressWrap.hidden = true;
      editing = false;
    }
    $('editCheckoutDetails').addEventListener('click', function () {
      editing = true;
      summary.hidden = true;
      detailsGrid.hidden = false;
      status.hidden = false;
      addressWrap.hidden = addresses.length < 2;
      addressSelect.value = '';
      $('editCheckoutDetails').setAttribute('aria-expanded', 'true');
      $('customerAddress').focus({ preventScroll: true });
    });
    checkoutUi = {
      reveal: function () {
        summary.hidden = true; detailsGrid.hidden = false; status.hidden = !savedProfileLoaded;
        $('editCheckoutDetails').setAttribute('aria-expanded', 'true'); editing = true;
      },
      refresh: function () { if (savedProfileLoaded) renderSummary(); }
    };
    fetch('/api/accounts/me', { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) return null;
      return r.json();
    }).then(function (data) {
      if (!data || !data.user) return;
      profile = data.user;
      savedProfileLoaded = true;
      setIfEmpty('customerName', profile.name);
      setIfEmpty('customerNumber', profile.phone);
      setIfEmpty('customerEmail', profile.email);
      setIfEmpty('customerGST', profile.gstin);
      addresses = Array.isArray(data.addresses) ? data.addresses : [];
      status.hidden = false;
      var defaultAddress = addresses.find(function (a) { return !!a.is_default; }) || addresses[0] || null;
      if (defaultAddress) {
        useAddress(defaultAddress, false);
      }
      if (!addresses.length) { calculateQuote(); return; }
      addressSelect.replaceChildren();
      var prompt = document.createElement('option'); prompt.value = ''; prompt.textContent = 'Choose a saved address';
      addressSelect.appendChild(prompt);
      addresses.forEach(function (a, index) {
        var option = document.createElement('option'); option.value = String(index);
        option.textContent = [a.label || 'Address', a.line1, a.city, a.state, a.pincode].filter(Boolean).join(' · ');
        addressSelect.appendChild(option);
      });
      addressWrap.hidden = false;
      var defaultIndex = addresses.findIndex(function (a) { return !!a.is_default; });
      if (defaultIndex < 0) defaultIndex = 0;
      addressSelect.value = String(defaultIndex);
      if (addresses.length === 1) {
        addressWrap.hidden = true;
      } else {
        var prompt = addressSelect.options[0];
        if (prompt) prompt.textContent = 'Choose another saved address';
      }
      addressSelect.addEventListener('change', function () {
        if (addressSelect.value === '') return;
        var selected = addresses[parseInt(addressSelect.value, 10)];
        if (!selected) return;
        useAddress(selected, true);
        if (editing) renderSummary();
      });
      status.textContent = 'Signed in as ' + profile.email + '. Your details are saved to your account. Update them here for this order only.';
      renderSummary();
      calculateQuote();
    }).catch(function () { calculateQuote(); });
  })();

  Array.prototype.forEach.call(
    document.querySelectorAll('[data-copy]'),
    function (btn) {
      btn.addEventListener('click', function () { copyBankDetail(btn, btn.dataset.copy); });
    }
  );

  Array.prototype.forEach.call(
    document.querySelectorAll('[data-paytab]'),
    function (btn) {
      btn.addEventListener('click', function () { switchPayTab(btn.dataset.paytab); setWaHref(); if (MQ.member) calculateQuote(); });
    }
  );

  var printBtn = $('printQuote');
  if (printBtn) printBtn.addEventListener('click', function () { window.print(); });

  /* ── DETAILS CHECK ──────────────────────────────────────────
     Every action that confirms an order (Razorpay, PayU, WhatsApp) needs to know who it is for and where it goes. The fields are in the order
     summary right next to those buttons, so a miss is shown on the field itself and focus goes to the first one. Also makes sure a delivery
     state is known: checkout charges shipping by state, so an order without one would be under-charged. Returns true when all is present. */
  var GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
  function setFieldError(id, msg) {
    var inp = $(id), err = $('err-' + id);
    if (inp) { if (msg) inp.setAttribute('aria-invalid', 'true'); else inp.removeAttribute('aria-invalid'); }
    if (err) { err.textContent = msg || ''; err.hidden = !msg; }
  }
  function requireDetails() {
    var gShort = groupShortfall();
    if (gShort) { renderGroupNote(); var gn = $('groupMoqNote'); if (gn) gn.scrollIntoView({ block: 'center', behavior: 'smooth' }); return false; }
    var name = $('customerName').value.trim(), phone = $('customerNumber').value.replace(/\D/g, '').slice(-10), addr = $('customerAddress').value.trim();
    var email = $('customerEmail').value.trim();
    var pin = $('customerPincode').value.trim(), gst = $('customerGST').value.trim().toUpperCase(), bad = [];
    function check(id, isBad, msg) { setFieldError(id, isBad ? msg : ''); if (isBad) bad.push(id); }
    check('customerName', name.length < 2, 'Enter your name');
    check('customerNumber', phone.length !== 10, 'Enter a 10-digit mobile number');
    check('customerEmail', !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email), 'Enter a valid email for shipping updates');
    check('customerAddress', addr.length < 10, 'Enter the full delivery address');
    var pinOk = /^\d{6}$/.test(pin);
    check('customerPincode', !pinOk || !$('customerState').value, !pinOk ? 'Enter the 6-digit pincode' : ($('stateFallback').hidden ? 'Check the pincode: we could not find a state for it' : 'Choose your state'));
    check('customerGST', !!gst && !GSTIN_RE.test(gst), 'This GST number is not valid. Leave it blank if you have none');
    if (bad.length) {
      if (checkoutUi) checkoutUi.reveal();
      var first = bad[0] === 'customerPincode' && !$('stateFallback').hidden && pinOk ? $('stateFallback') : $(bad[0]);
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else if (checkoutUi) checkoutUi.refresh();
    return bad.length === 0;
  }
  window.NTAGZ_REQUIRE_DETAILS = requireDetails; /* used by the Razorpay and PayU buttons in order.html */
  ['customerName', 'customerNumber', 'customerEmail', 'customerAddress', 'customerPincode', 'customerGST'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      setFieldError(id, '');
      if (id === 'customerAddress' || id === 'customerPincode' || id === 'customerState') calculateQuote();
    });
  });
  ['customerAddress', 'customerPincode'].forEach(function (id) {
    $(id).addEventListener('change', function () { checkPincodeLength($('customerPincode').value); calculateQuote(); });
  });

  /* Order has been handed off to WhatsApp for confirmation — the
     cart's job is done, so clear it rather than leaving stale items
     waiting for the next visit. */
  $('waLink').addEventListener('click', function (e) {
    if (!selectedIds.length) { e.preventDefault(); return; }
    if (!requireDetails()) { e.preventDefault(); return; } /* the order cannot be recorded or delivered without the details */
    setWaHref();
    recordOfflineOrder(); /* server prices + stores it as an UNPAID order; never blocks WA */
    if (CART && selectedIds.length) CART.clear();
  });

  function recordOfflineOrder() {
    if (!selectedIds.length) return;
    var tab = document.querySelector('.pay-tab.active');
    var pay = tab && tab.getAttribute('data-paytab');
    var items = selectedIds.map(function (id) { return { id: id, qty: CATALOG.byId(id).fixed ? 1 : (quantities[id] || 0) }; });
    fetch((window.paymentApi || '/api') + '/orders/offline', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
      body: JSON.stringify({
        method: pay === 'bank' ? 'bank' : pay === 'upi' ? 'upi' : 'whatsapp', items: items, quoteRef: $('quoteNum').textContent,
        name: $('customerName').value.trim(), phone: $('customerNumber').value.trim(), address: $('customerAddress').value.trim(),
        pincode: $('customerPincode').value.trim(), state: $('customerState').value, email: $('customerEmail').value.trim(), gstin: $('customerGST').value.trim()
      })
    }).catch(function () { /* the WhatsApp message + sheet ledger remain the fallback record */ });
  }

  /* ── INITIAL SELECTION ──────────────────────────────────────
     This page is the cart's checkout step: whatever the customer
     added on the homepage is waiting in localStorage. The
     ?add=id,id2 query string is a secondary entry point (a direct
     link straight into the order page) and only applies when the
     cart is empty, so it can never clobber items the customer
     already picked. */
  function seedFromCart() {
    if (!CART) return false;
    var cart = CART.read();
    var ids = Object.keys(cart);
    ids.forEach(function (id) {
      var p = CATALOG.byId(id);
      if (!p) return;
      selectedIds.push(id);
      quantities[id] = p.fixed ? 1 : cart[id];
    });
    return ids.length > 0;
  }

  var seededFromCart = seedFromCart();
  /* Shareable cart links: ?add=<id>[:<qty>][,<id>[:<qty>]] and, for one product, &qty=<n>
     (what the shopping assistant sends). Without a quantity a link only seeds an EMPTY cart; with an
     explicit quantity it also applies over a saved cart, so "buy 10 coins" always opens as 10 coins. */
  (function applyDeepLink() {
    var params = new URLSearchParams(location.search), raw = params.get('add');
    if (!raw) return;
    var single = params.get('qty'), parts = raw.split(',').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 20), changed = false;
    parts.forEach(function (part) {
      var bits = part.split(':'), id = bits[0], p = CATALOG.byId(id);
      if (!p) return;
      var rawQty = bits.length > 1 ? bits[1] : (parts.length === 1 ? single : null);
      var explicit = rawQty != null && /^\d{1,6}$/.test(rawQty) && parseInt(rawQty, 10) > 0;
      if (seededFromCart && !explicit) return;
      addProduct(id);
      if (explicit && !p.fixed) quantities[id] = Math.max(CATALOG.moqFor(p), clampQty(p, parseInt(rawQty, 10)));
      changed = true;
    });
    if (changed) syncCart();
  })();

  /* ── INIT ─────────────────────────────────────────────────── */
  renderGrid();
  renderSelectedItems();
  calculateQuote();


  /* ── Sticky mobile order bar: mirrors the quote total, hides when the quote card is
     on screen or a field has focus (so it never covers the keyboard / inputs). ── */
  (function () {
    var bar = $('orderBar'), quote = $('quote-card');
    if (!bar || !quote) return;
    var inView = false, typing = false;
    function sync() {
      var inputs = document.querySelectorAll('#selectedItems .qty-input');
      var pcs = 0;
      inputs.forEach(function (i) { pcs += parseInt(i.value, 10) || 0; });
      var n = selectedIds.length;
      $('obTotal').textContent = $('outTotal').textContent;
      $('obCount').textContent = n + (n === 1 ? ' product' : ' products') + (pcs ? ' · ' + pcs + ' pcs' : '');
      bar.hidden = !n || inView || typing;
      document.body.classList.toggle('has-order-bar', !bar.hidden);
    }
    new MutationObserver(sync).observe($('outTotal'), { childList: true, characterData: true, subtree: true });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (e) { inView = e[0].isIntersecting; sync(); }).observe(quote);
    }
    document.addEventListener('focusin', function (e) { typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName); sync(); });
    document.addEventListener('focusout', function () { typing = false; setTimeout(sync, 0); });
    sync();
  })();

  /* Live prices / availability from the admin catalogue (same numbers the server charges). Falls back silently. */
  if (window.NTAGZ_LIVE) {
    window.NTAGZ_LIVE.ready.then(function (data) {
      if (!data || !window.NTAGZ_LIVE.apply(CATALOG, data)) return;
      selectedIds = selectedIds.filter(function (id) {
        var p = CATALOG.byId(id);
        return !(p && p.live && p.live.active === false) && !(p && isUnavailable(p));
      });
      selectedIds.forEach(function (id) {
        var p = CATALOG.byId(id);
        if (!p.fixed && quantities[id]) quantities[id] = Math.max(CATALOG.moqFor(p), clampQty(p, quantities[id]));
      });
      renderGrid();
      renderSelectedItems();
      calculateQuote();
      syncCart();
    });
  }

  if (selectedIds.length) {
    var target = document.getElementById('products');
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
})();

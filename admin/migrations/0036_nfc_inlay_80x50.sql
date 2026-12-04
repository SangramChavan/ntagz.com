-- New product: NFC RFID Inlay 80x50 mm (213 inlay). Price Rs 46.16 ex-GST = 4616 paise. built_in = 1: also listed in functions/lib/pricing.js and js/catalog.js.
-- ADDITIVE (one INSERT). Rollback: UPDATE products SET active = 0 WHERE id = 'nfc-inlay-80x50';  (orders may reference it, so never DELETE)
INSERT INTO products (id, sku, name, description, category, image_url, price_paise, unit, all_inclusive, built_in, track_stock, active)
VALUES ('nfc-inlay-80x50', 'INL8050', 'NFC RFID Inlay 80×50 mm (213 Inlay)', 'Bare 80 × 50 mm NFC RFID inlay (213 chip, 13.56 MHz, ISO/IEC 14443A, NTAG215-compatible) for card makers and label converters.', 'nfc', 'images/nfc-inlay-80x50.webp', 4616, 'pc', 0, 1, 0, 1);

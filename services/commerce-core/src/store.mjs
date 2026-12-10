/**
 * SQLite WAL Store (node:sqlite) for QuantCommerce `commerce-core`.
 *
 * Enforces:
 *   - PRAGMA journal_mode = WAL, synchronous = FULL, foreign_keys = ON
 *   - Strictly integer money & quantity columns (CHECK typeof(...) = 'integer')
 *   - Physical oversell prevention CHECK (reserved_qty <= on_hand_qty)
 *   - Append-only immutability triggers on order_state_transitions,
 *     quantpay_webhook_events, and mcp_consent_audit
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS merchants (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL UNIQUE,
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  gstin          TEXT,
  state_code     TEXT NOT NULL CHECK (length(state_code) = 2),
  pay_account_id TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id            TEXT PRIMARY KEY,
  merchant_id   TEXT NOT NULL REFERENCES merchants(id),
  org_id        TEXT NOT NULL,
  handle        TEXT NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  hsn_code      TEXT NOT NULL DEFAULT '9983',
  gst_rate_bps  INTEGER NOT NULL DEFAULT 1800 CHECK (typeof(gst_rate_bps) = 'integer' AND gst_rate_bps >= 0 AND gst_rate_bps <= 2800),
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (merchant_id, handle)
);

CREATE INDEX IF NOT EXISTS idx_products_org_status
  ON products (org_id, status);

CREATE TABLE IF NOT EXISTS product_variants (
  id               TEXT PRIMARY KEY,
  product_id       TEXT NOT NULL REFERENCES products(id),
  merchant_id      TEXT NOT NULL REFERENCES merchants(id),
  org_id           TEXT NOT NULL,
  sku              TEXT NOT NULL,
  title            TEXT NOT NULL,
  price_paise      INTEGER NOT NULL CHECK (typeof(price_paise) = 'integer' AND price_paise > 0),
  compare_at_paise INTEGER CHECK (compare_at_paise IS NULL OR (typeof(compare_at_paise) = 'integer' AND compare_at_paise >= price_paise)),
  currency         TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  attributes_json  TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (merchant_id, sku)
);

CREATE TABLE IF NOT EXISTS inventory_levels (
  variant_id    TEXT PRIMARY KEY REFERENCES product_variants(id),
  merchant_id   TEXT NOT NULL REFERENCES merchants(id),
  org_id        TEXT NOT NULL,
  on_hand_qty   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(on_hand_qty) = 'integer' AND on_hand_qty >= 0),
  reserved_qty  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(reserved_qty) = 'integer' AND reserved_qty >= 0 AND reserved_qty <= on_hand_qty),
  fulfilled_qty INTEGER NOT NULL DEFAULT 0 CHECK (typeof(fulfilled_qty) = 'integer' AND fulfilled_qty >= 0),
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id                    TEXT PRIMARY KEY,
  order_number          TEXT NOT NULL UNIQUE,
  merchant_id           TEXT NOT NULL REFERENCES merchants(id),
  org_id                TEXT NOT NULL,
  customer_id           TEXT NOT NULL,
  state                 TEXT NOT NULL CHECK (state IN ('CART', 'CHECKOUT_PENDING', 'PAID', 'FULFILLED', 'REFUNDED')),
  buyer_state_code      TEXT NOT NULL CHECK (length(buyer_state_code) = 2),
  currency              TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  subtotal_paise        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(subtotal_paise) = 'integer' AND subtotal_paise >= 0),
  discount_paise        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(discount_paise) = 'integer' AND discount_paise >= 0),
  cgst_paise            INTEGER NOT NULL DEFAULT 0 CHECK (typeof(cgst_paise) = 'integer' AND cgst_paise >= 0),
  sgst_paise            INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sgst_paise) = 'integer' AND sgst_paise >= 0),
  igst_paise            INTEGER NOT NULL DEFAULT 0 CHECK (typeof(igst_paise) = 'integer' AND igst_paise >= 0),
  tax_total_paise       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(tax_total_paise) = 'integer' AND tax_total_paise >= 0),
  total_paise           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(total_paise) = 'integer' AND total_paise >= 0),
  refunded_paise        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(refunded_paise) = 'integer' AND refunded_paise >= 0 AND refunded_paise <= total_paise),
  payment_intent_id     TEXT,
  payment_status        TEXT NOT NULL DEFAULT 'NONE' CHECK (payment_status IN ('NONE', 'INTENT_CREATED', 'CAPTURED', 'REFUNDED')),
  fulfillment_status    TEXT NOT NULL DEFAULT 'UNFULFILLED' CHECK (fulfillment_status IN ('UNFULFILLED', 'FULFILLED')),
  tracking_ref          TEXT,
  shipping_address_json TEXT NOT NULL DEFAULT '{}',
  metadata_json         TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  CHECK (cgst_paise + sgst_paise + igst_paise = tax_total_paise),
  CHECK (subtotal_paise - discount_paise + tax_total_paise = total_paise)
);

CREATE INDEX IF NOT EXISTS idx_orders_org_state
  ON orders (org_id, state, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders(id),
  variant_id          TEXT NOT NULL REFERENCES product_variants(id),
  product_id          TEXT NOT NULL REFERENCES products(id),
  sku                 TEXT NOT NULL,
  title               TEXT NOT NULL,
  qty                 INTEGER NOT NULL CHECK (typeof(qty) = 'integer' AND qty > 0),
  unit_price_paise    INTEGER NOT NULL CHECK (typeof(unit_price_paise) = 'integer' AND unit_price_paise > 0),
  gst_rate_bps        INTEGER NOT NULL CHECK (typeof(gst_rate_bps) = 'integer' AND gst_rate_bps >= 0 AND gst_rate_bps <= 2800),
  line_subtotal_paise INTEGER NOT NULL CHECK (typeof(line_subtotal_paise) = 'integer' AND line_subtotal_paise > 0),
  cgst_paise          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(cgst_paise) = 'integer' AND cgst_paise >= 0),
  sgst_paise          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sgst_paise) = 'integer' AND sgst_paise >= 0),
  igst_paise          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(igst_paise) = 'integer' AND igst_paise >= 0),
  line_tax_paise      INTEGER NOT NULL DEFAULT 0 CHECK (typeof(line_tax_paise) = 'integer' AND line_tax_paise >= 0),
  line_total_paise    INTEGER NOT NULL CHECK (typeof(line_total_paise) = 'integer' AND line_total_paise > 0),
  created_at          TEXT NOT NULL,
  UNIQUE (order_id, variant_id),
  CHECK (cgst_paise + sgst_paise + igst_paise = line_tax_paise),
  CHECK (line_subtotal_paise + line_tax_paise = line_total_paise)
);

CREATE TABLE IF NOT EXISTS inventory_reservations (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id),
  variant_id  TEXT NOT NULL REFERENCES product_variants(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  qty         INTEGER NOT NULL CHECK (typeof(qty) = 'integer' AND qty > 0),
  status      TEXT NOT NULL CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (order_id, variant_id)
);

CREATE TABLE IF NOT EXISTS order_state_transitions (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  id               TEXT NOT NULL UNIQUE,
  order_id         TEXT NOT NULL REFERENCES orders(id),
  from_state       TEXT,
  to_state         TEXT NOT NULL CHECK (to_state IN ('CART', 'CHECKOUT_PENDING', 'PAID', 'FULFILLED', 'REFUNDED')),
  actor_id         TEXT NOT NULL,
  reason           TEXT NOT NULL DEFAULT '',
  payment_event_id TEXT,
  metadata_json    TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_transitions_order
  ON order_state_transitions (order_id, seq);

CREATE TABLE IF NOT EXISTS payment_intents (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES orders(id),
  merchant_id     TEXT NOT NULL REFERENCES merchants(id),
  org_id          TEXT NOT NULL,
  pay_account_id  TEXT NOT NULL,
  amount_paise    INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  currency        TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  methods_json    TEXT NOT NULL DEFAULT '["upi","card","netbanking"]',
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL CHECK (status IN ('PENDING', 'AUTHORIZED', 'CAPTURED', 'REFUNDED', 'FAILED')),
  checkout_url    TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quantpay_webhook_events (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id          TEXT NOT NULL UNIQUE,
  event_type        TEXT NOT NULL,
  payment_intent_id TEXT,
  order_id          TEXT,
  signature_valid   INTEGER NOT NULL CHECK (signature_valid IN (0, 1)),
  timestamp_sec     INTEGER NOT NULL CHECK (typeof(timestamp_sec) = 'integer'),
  payload_sha256    TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  outcome           TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_consent_audit (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  consent_id TEXT,
  org_id     TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  tool_name  TEXT NOT NULL,
  args_hash  TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Append-only immutability triggers
CREATE TRIGGER IF NOT EXISTS tr_order_transitions_no_update BEFORE UPDATE ON order_state_transitions BEGIN SELECT RAISE(ABORT, 'order_state_transitions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_order_transitions_no_delete BEFORE DELETE ON order_state_transitions BEGIN SELECT RAISE(ABORT, 'order_state_transitions is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_quantpay_webhooks_no_update BEFORE UPDATE ON quantpay_webhook_events BEGIN SELECT RAISE(ABORT, 'quantpay_webhook_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_quantpay_webhooks_no_delete BEFORE DELETE ON quantpay_webhook_events BEGIN SELECT RAISE(ABORT, 'quantpay_webhook_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_mcp_consent_audit_no_update BEFORE UPDATE ON mcp_consent_audit BEGIN SELECT RAISE(ABORT, 'mcp_consent_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_mcp_consent_audit_no_delete BEFORE DELETE ON mcp_consent_audit BEGIN SELECT RAISE(ABORT, 'mcp_consent_audit is append-only'); END;
`;

export function openStore(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
  return db;
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore if already rolled back
    }
    throw err;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

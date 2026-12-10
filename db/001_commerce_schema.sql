-- QuantCommerce PostgreSQL Schema (db/001_commerce_schema.sql)
-- Standalone isolated schema `quant_commerce` (ADR-031, zero cross-schema FKs).
-- Strictly integer minor units (paise via BIGINT / INTEGER) — zero floating-point money columns.
-- Mirrors the runtime SQLite WAL contract in services/commerce-core/src/store.mjs.

CREATE SCHEMA IF NOT EXISTS quant_commerce;

CREATE TABLE IF NOT EXISTS quant_commerce.merchants (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL UNIQUE,
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  gstin          TEXT,
  state_code     TEXT NOT NULL CHECK (char_length(state_code) = 2),
  pay_account_id TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_commerce.products (
  id            TEXT PRIMARY KEY,
  merchant_id   TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  org_id        TEXT NOT NULL,
  handle        TEXT NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  hsn_code      TEXT NOT NULL DEFAULT '9983',
  gst_rate_bps  INTEGER NOT NULL DEFAULT 1800 CHECK (gst_rate_bps >= 0 AND gst_rate_bps <= 2800),
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, handle)
);

CREATE INDEX IF NOT EXISTS idx_quant_commerce_products_org
  ON quant_commerce.products (org_id, status);

CREATE TABLE IF NOT EXISTS quant_commerce.product_variants (
  id               TEXT PRIMARY KEY,
  product_id       TEXT NOT NULL REFERENCES quant_commerce.products(id),
  merchant_id      TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  org_id           TEXT NOT NULL,
  sku              TEXT NOT NULL,
  title            TEXT NOT NULL,
  price_paise      BIGINT NOT NULL CHECK (price_paise > 0),
  compare_at_paise BIGINT CHECK (compare_at_paise IS NULL OR compare_at_paise >= price_paise),
  currency         TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  attributes_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  status           TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, sku)
);

CREATE TABLE IF NOT EXISTS quant_commerce.inventory_levels (
  variant_id    TEXT PRIMARY KEY REFERENCES quant_commerce.product_variants(id),
  merchant_id   TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  org_id        TEXT NOT NULL,
  on_hand_qty   INTEGER NOT NULL DEFAULT 0 CHECK (on_hand_qty >= 0),
  reserved_qty  INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0 AND reserved_qty <= on_hand_qty),
  fulfilled_qty INTEGER NOT NULL DEFAULT 0 CHECK (fulfilled_qty >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_commerce.orders (
  id                    TEXT PRIMARY KEY,
  order_number          TEXT NOT NULL UNIQUE,
  merchant_id           TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  org_id                TEXT NOT NULL,
  customer_id           TEXT NOT NULL,
  state                 TEXT NOT NULL CHECK (state IN ('CART', 'CHECKOUT_PENDING', 'PAID', 'FULFILLED', 'REFUNDED')),
  buyer_state_code      TEXT NOT NULL CHECK (char_length(buyer_state_code) = 2),
  currency              TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  subtotal_paise        BIGINT NOT NULL DEFAULT 0 CHECK (subtotal_paise >= 0),
  discount_paise        BIGINT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
  cgst_paise            BIGINT NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise            BIGINT NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  igst_paise            BIGINT NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
  tax_total_paise       BIGINT NOT NULL DEFAULT 0 CHECK (tax_total_paise >= 0),
  total_paise           BIGINT NOT NULL DEFAULT 0 CHECK (total_paise >= 0),
  refunded_paise        BIGINT NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0 AND refunded_paise <= total_paise),
  payment_intent_id     TEXT,
  payment_status        TEXT NOT NULL DEFAULT 'NONE' CHECK (payment_status IN ('NONE', 'INTENT_CREATED', 'CAPTURED', 'REFUNDED')),
  fulfillment_status    TEXT NOT NULL DEFAULT 'UNFULFILLED' CHECK (fulfillment_status IN ('UNFULFILLED', 'FULFILLED')),
  tracking_ref          TEXT,
  shipping_address_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cgst_paise + sgst_paise + igst_paise = tax_total_paise),
  CHECK (subtotal_paise - discount_paise + tax_total_paise = total_paise)
);

CREATE INDEX IF NOT EXISTS idx_quant_commerce_orders_org_state
  ON quant_commerce.orders (org_id, state, created_at DESC);

CREATE TABLE IF NOT EXISTS quant_commerce.order_items (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES quant_commerce.orders(id),
  variant_id          TEXT NOT NULL REFERENCES quant_commerce.product_variants(id),
  product_id          TEXT NOT NULL REFERENCES quant_commerce.products(id),
  sku                 TEXT NOT NULL,
  title               TEXT NOT NULL,
  qty                 INTEGER NOT NULL CHECK (qty > 0),
  unit_price_paise    BIGINT NOT NULL CHECK (unit_price_paise > 0),
  gst_rate_bps        INTEGER NOT NULL CHECK (gst_rate_bps >= 0 AND gst_rate_bps <= 2800),
  line_subtotal_paise BIGINT NOT NULL CHECK (line_subtotal_paise > 0),
  cgst_paise          BIGINT NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise          BIGINT NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  igst_paise          BIGINT NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
  line_tax_paise      BIGINT NOT NULL DEFAULT 0 CHECK (line_tax_paise >= 0),
  line_total_paise    BIGINT NOT NULL CHECK (line_total_paise > 0),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, variant_id),
  CHECK (cgst_paise + sgst_paise + igst_paise = line_tax_paise),
  CHECK (line_subtotal_paise + line_tax_paise = line_total_paise)
);

CREATE TABLE IF NOT EXISTS quant_commerce.inventory_reservations (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES quant_commerce.orders(id),
  variant_id  TEXT NOT NULL REFERENCES quant_commerce.product_variants(id),
  merchant_id TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  qty         INTEGER NOT NULL CHECK (qty > 0),
  status      TEXT NOT NULL CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, variant_id)
);

CREATE TABLE IF NOT EXISTS quant_commerce.order_state_transitions (
  seq              BIGSERIAL PRIMARY KEY,
  id               TEXT NOT NULL UNIQUE,
  order_id         TEXT NOT NULL REFERENCES quant_commerce.orders(id),
  from_state       TEXT,
  to_state         TEXT NOT NULL CHECK (to_state IN ('CART', 'CHECKOUT_PENDING', 'PAID', 'FULFILLED', 'REFUNDED')),
  actor_id         TEXT NOT NULL,
  reason           TEXT NOT NULL DEFAULT '',
  payment_event_id TEXT,
  metadata_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_commerce.payment_intents (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES quant_commerce.orders(id),
  merchant_id     TEXT NOT NULL REFERENCES quant_commerce.merchants(id),
  org_id          TEXT NOT NULL,
  pay_account_id  TEXT NOT NULL,
  amount_paise    BIGINT NOT NULL CHECK (amount_paise > 0),
  currency        TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  methods_json    JSONB NOT NULL DEFAULT '["upi","card","netbanking"]'::jsonb,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL CHECK (status IN ('PENDING', 'AUTHORIZED', 'CAPTURED', 'REFUNDED', 'FAILED')),
  checkout_url    TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_commerce.quantpay_webhook_events (
  seq               BIGSERIAL PRIMARY KEY,
  event_id          TEXT NOT NULL UNIQUE,
  event_type        TEXT NOT NULL,
  payment_intent_id TEXT,
  order_id          TEXT,
  signature_valid   BOOLEAN NOT NULL,
  timestamp_sec     BIGINT NOT NULL,
  payload_sha256    TEXT NOT NULL,
  payload_json      JSONB NOT NULL,
  outcome           TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_commerce.mcp_consent_audit (
  seq        BIGSERIAL PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE,
  consent_id TEXT,
  org_id     TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  tool_name  TEXT NOT NULL,
  args_hash  TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fail-closed tenant Row-Level Security scaffolding (ADR-025)
ALTER TABLE quant_commerce.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_commerce.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_commerce.payment_intents ENABLE ROW LEVEL SECURITY;

CREATE POLICY quant_commerce_products_isolation ON quant_commerce.products
  USING (org_id = current_setting('app.current_org', true));

CREATE POLICY quant_commerce_orders_isolation ON quant_commerce.orders
  USING (org_id = current_setting('app.current_org', true));

CREATE POLICY quant_commerce_payment_intents_isolation ON quant_commerce.payment_intents
  USING (org_id = current_setting('app.current_org', true));

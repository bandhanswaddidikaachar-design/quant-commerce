# QuantCommerce (`quant-commerce`)

Standalone **Medusa MIT CE** Commerce Engine with an **EE-Strip License Firewall**, **Multi-Merchant Catalog**, **Atomic Inventory Reservation**, **Integer Paise + GST Tax Calculation**, **QuantPay Settlement Webhooks**, **QuantChat Mini-App Storefront Projection**, and **ADR-025 Scoped `/mcp` Tools**.

Built strictly outside `quant-platform` per **ADR-031**, licensed under **MIT** (`LICENSE`), and stripped of all Medusa Enterprise / Cloud / Telemetry paths (`NOTICES.txt`, `scripts/license-firewall.mjs`).

> **ZERO CARD CUSTODY:** `quant-commerce` never collects, stores, or logs PAN, CVV, or bank credentials. All payments settle exclusively through **QuantPay** via signed Payment Intents and HMAC-SHA256 verified webhooks.

## Core Capabilities (`services/commerce-core`)

1. **Zero-Dependency Node 24 ESM + `node:sqlite` WAL + Isolated Postgres DDL (`db/001_commerce_schema.sql`)**
   - Uses Node.js 24 built-ins only (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:path`, `node:url`) per **ADR-011**.
   - SQLite runs with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, and append-only immutability triggers on `order_state_transitions`, `quantpay_webhook_events`, and `mcp_consent_audit`.
   - Isolated PostgreSQL schema `quant_commerce` with zero cross-schema foreign keys and tenant Row-Level Security (`app.current_org`).

2. **Multi-Merchant Catalog & Atomic Inventory Reservation (Zero Oversell)**
   - Merchants register with `org_id`, `slug`, `state_code` (Indian GST state code), and `pay_account_id`.
   - Products carry HSN codes and integer GST slab rates in basis points (`0`, `500`, `1200`, `1800`, `2800`).
   - Variants carry integer `price_paise` (`INR` only in v1) and SKU uniqueness per merchant.
   - Inventory reservations execute inside `BEGIN IMMEDIATE` atomic transactions checking `(on_hand_qty - reserved_qty) >= qty` — eliminating concurrent oversell.

3. **Order State Machine & Integer Paise + GST Math**
   - Deterministic state machine: `CART -> CHECKOUT_PENDING -> PAID -> FULFILLED | REFUNDED`.
   - Exact `BigInt` integer paise arithmetic with half-up GST rounding:
     - Intra-state (`merchant.state_code === buyer_state_code`): splits GST into `cgst_paise` + `sgst_paise` (with remainder paise preserved so `cgst + sgst === tax_total`).
     - Inter-state (`merchant.state_code !== buyer_state_code`): assigns full `igst_paise`.

4. **QuantPay Payment Intent & Webhook Settlement Contract**
   - `POST /v1/orders/:id/checkout` atomically reserves inventory, transitions `CART -> CHECKOUT_PENDING`, and creates an idempotent QuantPay Payment Intent.
   - `POST /v1/quantpay/webhooks` verifies `QuantPay-Signature: t=<unix>,v1=<hex>` (`HMAC-SHA256` over `${t}.${rawBody}` via `timingSafeEqual`), enforces a 300s replay window, verifies integer `amount_paise` & `INR` currency match, and deduplicates by `event.id`.
   - Verified `payment_intent.captured` / `payment_intent.succeeded` transitions `CHECKOUT_PENDING -> PAID` and commits reserved inventory; verified `refund.succeeded` / `payment_intent.refunded` transitions `PAID | FULFILLED -> REFUNDED`.

5. **QuantChat Mini-App Storefront Projection & `/mcp` Scoped Tools (ADR-025)**
   - `GET /mini/manifest.json`, `GET /mini/storefront`, and `GET /mini/orders/:id` expose lightweight, mobile-ready (`390x844`) projections for QuantChat Mini-Apps.
   - `GET /mcp/tools` and `POST /mcp` (`tools/list`, `tools/call`) enforce QuantID `x-quant-org` / `x-quant-user` / `x-quant-scopes`, fail closed on cross-org access, and require an ADR-025 `Consent Sheet` grant (`X-Quant-Consent` / `args.consent`) for all mutating tools plus `urn:quant:mfa` step-up for refunds.

## Quickstart

```bash
# Run EE-strip license firewall
npm run test:license

# Run full commerce-core + firewall test suite (node --test)
npm test

# Start commerce-core HTTP server (default http://127.0.0.1:4333)
npm start
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QUANT_COMMERCE_PORT` | `4333` | HTTP server port |
| `QUANT_COMMERCE_BIND` | `127.0.0.1` | Bind address |
| `QUANT_COMMERCE_DB_PATH` | `./data/quant-commerce.sqlite` | SQLite WAL database path |
| `QUANT_PAY_WEBHOOK_SECRET` | Ephemeral dev CSPRNG secret | HMAC-SHA256 signing secret for `QuantPay-Signature` |
| `QUANT_PAY_BASE` | `https://sandbox.pay.quantrinity.in` | QuantPay API base URL |

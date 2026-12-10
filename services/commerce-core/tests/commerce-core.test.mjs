import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { auditQuantCommerce } from "../../../scripts/license-firewall.mjs";
import { createProduct, getProduct, registerMerchant } from "../src/catalog.mjs";
import { computeLineGst, formatInrFromPaise } from "../src/money.mjs";
import { addCartItem, checkoutOrder, createCart, fulfillOrder, getOrder } from "../src/orders.mjs";
import { createQuantPayIntent, processQuantPayWebhook, signQuantPayWebhook } from "../src/quantpay.mjs";
import { createCommerceServer } from "../src/server.mjs";
import { openStore } from "../src/store.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const TEST_WEBHOOK_SECRET = "quantpay-webhook-test-secret-2026";

function makeTempDir(prefix = "quant-commerce-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("1. SQLite WAL persistence across close/reopen, append-only triggers & Postgres DDL integer money", () => {
  const ddl = readFileSync(join(REPO_ROOT, "db/001_commerce_schema.sql"), "utf8");
  assert.match(ddl, /CREATE SCHEMA IF NOT EXISTS quant_commerce/);
  assert.equal(/\b(FLOAT|DOUBLE|REAL|NUMERIC|DECIMAL)\b/i.test(ddl), false);

  const dir = makeTempDir();
  const dbPath = join(dir, "commerce.sqlite");
  try {
    const db1 = openStore(dbPath);
    const mode = db1.prepare("PRAGMA journal_mode;").get().journal_mode;
    assert.equal(mode.toLowerCase(), "wal");

    const merchant = registerMerchant(db1, {
      org_id: "org_wal",
      slug: "wal-mart",
      name: "WAL Store",
      state_code: "27",
    });

    const prod = createProduct(db1, {
      merchant_id: merchant.id,
      title: "Mechanical Keyboard",
      gst_rate_bps: 1800,
      variants: [{ sku: "KB-01", title: "Tactile", price_paise: 499_900, on_hand_qty: 10 }],
    });

    const cart = createCart(db1, { merchant_id: merchant.id, customer_id: "cust_1", buyer_state_code: "27" });
    addCartItem(db1, cart.id, { variant_id: prod.variants[0].id, qty: 1 });

    // Append-only trigger rejects mutation on transition log
    assert.throws(() => {
      db1.prepare("DELETE FROM order_state_transitions").run();
    }, /append-only/);

    db1.close();

    // Reopen database and confirm full persistence
    const db2 = openStore(dbPath);
    const persistedProd = getProduct(db2, prod.id);
    assert.equal(persistedProd.title, "Mechanical Keyboard");
    assert.equal(persistedProd.variants[0].price_paise, 499_900);
    assert.equal(persistedProd.variants[0].available_qty, 10);

    const persistedOrder = getOrder(db2, cart.id);
    assert.equal(persistedOrder.state, "CART");
    assert.equal(persistedOrder.items.length, 1);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Integer paise pricing & Indian GST math (CGST+SGST intra-state vs IGST inter-state + float rejection)", () => {
  // Reject float price_paise & invalid GST slab
  const db = openStore(":memory:");
  const m = registerMerchant(db, { org_id: "org_gst", slug: "gst-shop", name: "GST Shop", state_code: "27" });

  assert.throws(
    () =>
      createProduct(db, {
        merchant_id: m.id,
        title: "Float Price",
        gst_rate_bps: 1800,
        variants: [{ sku: "BAD-1", price_paise: 199.5, on_hand_qty: 5 }],
      }),
    (err) => err.code === "INVALID_INTEGER_AMOUNT" && err.status === 400,
  );

  assert.throws(
    () =>
      createProduct(db, {
        merchant_id: m.id,
        title: "Bad Slab",
        gst_rate_bps: 1750,
        variants: [{ sku: "BAD-2", price_paise: 1000, on_hand_qty: 5 }],
      }),
    (err) => err.code === "INVALID_GST_SLAB" && err.status === 400,
  );

  // Intra-state (MH 27 -> MH 27): 10100 paise (₹101.00) * 1 @ 5% GST (500 bps) = 505 paise tax -> CGST 252 + SGST 253 = 505
  const intra = computeLineGst({
    unitPricePaise: 10_100,
    qty: 1,
    gstRateBps: 500,
    merchantStateCode: "27",
    buyerStateCode: "27",
  });
  assert.equal(intra.supplyType, "INTRA_STATE");
  assert.equal(intra.lineSubtotalPaise, 10_100);
  assert.equal(intra.lineTaxPaise, 505);
  assert.equal(intra.cgstPaise, 252);
  assert.equal(intra.sgstPaise, 253);
  assert.equal(intra.igstPaise, 0);
  assert.equal(intra.cgstPaise + intra.sgstPaise, intra.lineTaxPaise);
  assert.equal(intra.lineTotalPaise, 10_605);
  assert.equal(formatInrFromPaise(intra.lineTotalPaise), "₹106.05");

  // Inter-state (MH 27 -> KA 29): 10100 paise * 1 @ 5% GST = IGST 505, CGST 0, SGST 0
  const inter = computeLineGst({
    unitPricePaise: 10_100,
    qty: 1,
    gstRateBps: 500,
    merchantStateCode: "27",
    buyerStateCode: "29",
  });
  assert.equal(inter.supplyType, "INTER_STATE");
  assert.equal(inter.cgstPaise, 0);
  assert.equal(inter.sgstPaise, 0);
  assert.equal(inter.igstPaise, 505);
  assert.equal(inter.lineTotalPaise, 10_605);

  // Half-up integer rounding check: 199 paise * 1 @ 18% = 35.82 paise -> 36 paise
  const rounded = computeLineGst({
    unitPricePaise: 199,
    qty: 1,
    gstRateBps: 1800,
    merchantStateCode: "27",
    buyerStateCode: "29",
  });
  assert.equal(rounded.lineTaxPaise, 36);
  assert.equal(rounded.lineTotalPaise, 235);
  db.close();
});

test("3. Multi-merchant isolation & atomic inventory reservation prevents oversell with rollback", () => {
  const db = openStore(":memory:");
  const m1 = registerMerchant(db, { org_id: "org_m1", slug: "m1", name: "Merchant One", state_code: "27" });
  const m2 = registerMerchant(db, { org_id: "org_m2", slug: "m2", name: "Merchant Two", state_code: "29" });

  const p1 = createProduct(db, {
    merchant_id: m1.id,
    title: "Limited Drop Tee",
    gst_rate_bps: 1200,
    variants: [
      { sku: "TEE-BLK-M", title: "Black M", price_paise: 100_000, on_hand_qty: 2 },
      { sku: "TEE-WHT-M", title: "White M", price_paise: 100_000, on_hand_qty: 5 },
    ],
  });
  const p2 = createProduct(db, {
    merchant_id: m2.id,
    title: "Other Merchant Cap",
    gst_rate_bps: 1200,
    variants: [{ sku: "CAP-1", title: "One Size", price_paise: 50_000, on_hand_qty: 5 }],
  });

  const limitedVar = p1.variants[0];
  const abundantVar = p1.variants[1];

  // Two buyers both add items while stock is unreserved
  const cart1 = createCart(db, { merchant_id: m1.id, customer_id: "buyer_1", buyer_state_code: "27" });
  addCartItem(db, cart1.id, { variant_id: limitedVar.id, qty: 2 });

  // Cross-merchant cart item must be rejected
  assert.throws(
    () => addCartItem(db, cart1.id, { variant_id: p2.variants[0].id, qty: 1 }),
    (err) => err.code === "CROSS_MERCHANT_CART_DENIED" && err.status === 409,
  );

  // Cart 2 has abundantVar (qty 3) AND limitedVar (qty 1)
  const cart2 = createCart(db, { merchant_id: m1.id, customer_id: "buyer_2", buyer_state_code: "29" });
  addCartItem(db, cart2.id, { variant_id: abundantVar.id, qty: 3 });
  addCartItem(db, cart2.id, { variant_id: limitedVar.id, qty: 1 });

  // Buyer 1 checks out first -> reserves all 2 units of limitedVar
  const checkedOut1 = checkoutOrder(db, cart1.id, { actorId: "buyer_1" });
  assert.equal(checkedOut1.state, "CHECKOUT_PENDING");
  assert.equal(getProduct(db, p1.id).variants[0].available_qty, 0);
  assert.equal(getProduct(db, p1.id).variants[0].reserved_qty, 2);

  // Buyer 2 checks out -> must fail atomically AND roll back abundantVar reservation (zero partial reservation!)
  assert.throws(
    () => checkoutOrder(db, cart2.id, { actorId: "buyer_2" }),
    (err) => err.code === "INSUFFICIENT_INVENTORY" && err.status === 409,
  );

  const afterP1 = getProduct(db, p1.id);
  assert.equal(afterP1.variants[0].reserved_qty, 2);
  assert.equal(afterP1.variants[0].available_qty, 0);
  assert.equal(afterP1.variants[1].reserved_qty, 0, "abundantVar reservation must roll back cleanly");
  assert.equal(afterP1.variants[1].available_qty, 5);
  assert.equal(getOrder(db, cart2.id).state, "CART");
  db.close();
});

test("4. Order state machine & HMAC-verified idempotent QuantPay webhook capture/refund + PCI guard", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "e2e.sqlite");
  const app = createCommerceServer({ dbPath, webhookSecret: TEST_WEBHOOK_SECRET });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const reqJson = async (method, path, body, headers = {}) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json() };
    };

    // Register merchant & product
    const mRes = await reqJson("POST", "/v1/merchants", {
      org_id: "org_acme",
      slug: "acme-retail",
      name: "Acme Retail",
      state_code: "27",
      gstin: "27AABCU9603R1ZM",
    });
    assert.equal(mRes.status, 201);
    const merchantId = mRes.data.merchant.id;

    const pRes = await reqJson("POST", "/v1/products", {
      merchant_id: merchantId,
      title: "Quant Earbuds",
      gst_rate_bps: 1800,
      hsn_code: "8518",
      variants: [{ sku: "EB-PRO", title: "Obsidian", price_paise: 200_000, on_hand_qty: 5 }],
    });
    assert.equal(pRes.status, 201);
    const variantId = pRes.data.product.variants[0].id;

    // PCI guard: reject PAN / CVV fields anywhere in request
    const pciRes = await reqJson("POST", "/v1/carts", {
      merchant_id: merchantId,
      customer_id: "cust_pci",
      card_number: "4111111111111111",
    });
    assert.equal(pciRes.status, 400);
    assert.equal(pciRes.data.code, "PCI_FORBIDDEN_FIELD");

    // Create cart & add 2 units (subtotal 400,000 + 18% IGST 72,000 = 472,000 paise)
    const cartRes = await reqJson("POST", "/v1/carts", {
      merchant_id: merchantId,
      customer_id: "cust_kiran",
      buyer_state_code: "29",
    });
    assert.equal(cartRes.status, 201);
    const orderId = cartRes.data.order.id;

    const addRes = await reqJson("POST", `/v1/carts/${orderId}/items`, { variant_id: variantId, qty: 2 });
    assert.equal(addRes.status, 200);
    assert.equal(addRes.data.order.subtotal_paise, 400_000);
    assert.equal(addRes.data.order.igst_paise, 72_000);
    assert.equal(addRes.data.order.total_paise, 472_000);

    // Invalid transition: cannot fulfill a CART
    const earlyFulfill = await reqJson("POST", `/v1/orders/${orderId}/fulfill`, {});
    assert.equal(earlyFulfill.status, 409);
    assert.equal(earlyFulfill.data.code, "INVALID_STATE_TRANSITION");

    // Checkout: CART -> CHECKOUT_PENDING + PaymentIntent created
    const checkoutRes = await reqJson("POST", `/v1/orders/${orderId}/checkout`, {}, {
      "idempotency-key": "chk-kiran-001",
    });
    assert.equal(checkoutRes.status, 200);
    assert.equal(checkoutRes.data.order.state, "CHECKOUT_PENDING");
    const intentId = checkoutRes.data.payment_intent.id;
    assert.equal(checkoutRes.data.payment_intent.amount_paise, 472_000);

    // Webhook security 1: Forged signature -> 401
    const capturePayload = JSON.stringify({
      id: "evt_cap_001",
      type: "payment_intent.captured",
      data: { payment_intent_id: intentId, amount_paise: 472_000, currency: "INR" },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const forgedRes = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "quantpay-signature": `t=${nowSec},v1=${"0".repeat(64)}`,
      },
      body: capturePayload,
    });
    assert.equal(forgedRes.status, 401);

    // Webhook security 2: Expired timestamp (> 300s) -> 401
    const staleTs = nowSec - 600;
    const staleSig = signQuantPayWebhook(capturePayload, TEST_WEBHOOK_SECRET, staleTs);
    const staleRes = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "quantpay-signature": staleSig },
      body: capturePayload,
    });
    assert.equal(staleRes.status, 401);
    assert.equal((await staleRes.json()).code, "EXPIRED_WEBHOOK_TIMESTAMP");

    // Webhook security 3: Amount tamper with valid HMAC -> 422
    const tamperedPayload = JSON.stringify({
      id: "evt_tamper_001",
      type: "payment_intent.captured",
      data: { payment_intent_id: intentId, amount_paise: 100, currency: "INR" },
    });
    const tamperRes = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "quantpay-signature": signQuantPayWebhook(tamperedPayload, TEST_WEBHOOK_SECRET, nowSec),
      },
      body: tamperedPayload,
    });
    assert.equal(tamperRes.status, 422);
    assert.equal((await reqJson("GET", `/v1/orders/${orderId}`)).data.order.state, "CHECKOUT_PENDING");

    // Valid capture webhook -> CHECKOUT_PENDING -> PAID + inventory committed (on_hand: 5 -> 3, reserved: 2 -> 0)
    const validSig = signQuantPayWebhook(capturePayload, TEST_WEBHOOK_SECRET, nowSec);
    const capRes = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "quantpay-signature": validSig },
      body: capturePayload,
    });
    assert.equal(capRes.status, 200);
    const capBody = await capRes.json();
    assert.equal(capBody.idempotent_replay, false);
    assert.equal(capBody.order.state, "PAID");

    const prodAfterPay = (await reqJson("GET", `/v1/products/${pRes.data.product.id}`)).data.product;
    assert.equal(prodAfterPay.variants[0].on_hand_qty, 3);
    assert.equal(prodAfterPay.variants[0].reserved_qty, 0);

    // Duplicate delivery of exact same webhook -> idempotent replay (200), zero double commit
    const dupRes = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "quantpay-signature": validSig },
      body: capturePayload,
    });
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.idempotent_replay, true);
    assert.equal((await reqJson("GET", `/v1/products/${pRes.data.product.id}`)).data.product.variants[0].on_hand_qty, 3);

    // Fulfill order -> PAID -> FULFILLED
    const fulRes = await reqJson("POST", `/v1/orders/${orderId}/fulfill`, {
      actorId: "ops_neha",
      tracking_ref: "BLUEDART-998877",
    });
    assert.equal(fulRes.status, 200);
    assert.equal(fulRes.data.order.state, "FULFILLED");
    assert.equal(fulRes.data.order.tracking_ref, "BLUEDART-998877");

    // Refund webhook -> FULFILLED -> REFUNDED + idempotent replay
    const refundPayload = JSON.stringify({
      id: "evt_ref_001",
      type: "refund.succeeded",
      data: { payment_intent_id: intentId, amount_paise: 472_000, currency: "INR", restock: false },
    });
    const refSig = signQuantPayWebhook(refundPayload, TEST_WEBHOOK_SECRET, nowSec);
    const refRes1 = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "quantpay-signature": refSig },
      body: refundPayload,
    });
    assert.equal(refRes1.status, 200);
    const refBody1 = await refRes1.json();
    assert.equal(refBody1.idempotent_replay, false);
    assert.equal(refBody1.order.state, "REFUNDED");
    assert.equal(refBody1.order.refunded_paise, 472_000);

    const refRes2 = await fetch(`${baseUrl}/v1/quantpay/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "quantpay-signature": refSig },
      body: refundPayload,
    });
    assert.equal(refRes2.status, 200);
    assert.equal((await refRes2.json()).idempotent_replay, true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. QuantChat Mini-App storefront projection & ADR-025 /mcp scoped tools + Consent Sheet", async () => {
  const dir = makeTempDir();
  const app = createCommerceServer({ dbPath: join(dir, "mcp.sqlite"), webhookSecret: TEST_WEBHOOK_SECRET });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const mA = registerMerchant(app.db, { org_id: "org_alpha", slug: "alpha", name: "Alpha Store", state_code: "27" });
    const mB = registerMerchant(app.db, { org_id: "org_beta", slug: "beta", name: "Beta Store", state_code: "29" });
    const pA = createProduct(app.db, {
      merchant_id: mA.id,
      title: "Alpha Coffee",
      gst_rate_bps: 500,
      variants: [{ sku: "COF-250", title: "250g", price_paise: 45_000, on_hand_qty: 12 }],
    });
    createProduct(app.db, {
      merchant_id: mB.id,
      title: "Beta Matcha",
      gst_rate_bps: 500,
      variants: [{ sku: "MAT-100", title: "100g", price_paise: 85_000, on_hand_qty: 4 }],
    });

    // QuantChat Mini-App manifest + storefront projection
    const manifest = await fetch(`${baseUrl}/mini/manifest.json`).then((r) => r.json());
    assert.equal(manifest.app_id, "quant.commerce");
    assert.ok(manifest.capabilities.includes("commerce.catalog.read"));

    const storefront = await fetch(`${baseUrl}/mini/storefront`).then((r) => r.json());
    assert.equal(storefront.schema, "quant.chat.miniapp.storefront.v1");
    assert.equal(storefront.items.length, 2);
    assert.equal(storefront.items.find((i) => i.title === "Alpha Coffee").variants[0].price_formatted, "₹450.00");

    // Create a PAID order on Alpha so we can test mini order card & MCP refund gate
    const cart = createCart(app.db, { merchant_id: mA.id, customer_id: "cust_mini", buyer_state_code: "27" });
    addCartItem(app.db, cart.id, { variant_id: pA.variants[0].id, qty: 1 });
    checkoutOrder(app.db, cart.id, { actorId: "cust_mini" });
    const { paymentIntent } = createQuantPayIntent(app.db, cart.id, { idempotencyKey: "mini-pay-1" });
    const rawCap = JSON.stringify({
      id: "evt_mini_1",
      type: "payment_intent.captured",
      data: { payment_intent_id: paymentIntent.id, amount_paise: paymentIntent.amount_paise, currency: "INR" },
    });
    processQuantPayWebhook(app.db, {
      rawBody: rawCap,
      signatureHeader: signQuantPayWebhook(rawCap, TEST_WEBHOOK_SECRET),
      secret: TEST_WEBHOOK_SECRET,
    });

    const orderCard = await fetch(`${baseUrl}/mini/orders/${cart.id}`).then((r) => r.json());
    assert.equal(orderCard.schema, "quant.chat.miniapp.order_card.v1");
    assert.equal(orderCard.state, "PAID");
    assert.equal(orderCard.totals.total_formatted, "₹472.50");

    // MCP tools list
    const toolsList = await fetch(`${baseUrl}/mcp/tools`).then((r) => r.json());
    assert.equal(toolsList.adr, "ADR-025");
    assert.ok(toolsList.tools.some((t) => t.name === "commerce.products.search"));

    // MCP read tool scoped strictly to org_alpha
    const mcpSearch = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.read",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "commerce.products.search", arguments: {} },
      }),
    }).then((r) => r.json());
    assert.equal(mcpSearch.result.data.products.length, 1);
    assert.equal(mcpSearch.result.data.products[0].title, "Alpha Coffee");

    // MCP cross-org tamper via arguments must be denied (403)
    const crossOrgRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.read",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "commerce.products.search", arguments: { org_id: "org_beta" } },
      }),
    });
    assert.equal(crossOrgRes.status, 403);
    assert.equal((await crossOrgRes.json()).code, "CROSS_ORG_DENIED");

    // MCP write tool without commerce.write scope -> 403 INSUFFICIENT_SCOPE
    const noScopeRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.read",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "commerce.inventory.adjust",
          arguments: { variant_id: pA.variants[0].id, delta_qty: 5 },
        },
      }),
    });
    assert.equal(noScopeRes.status, 403);
    assert.equal((await noScopeRes.json()).code, "INSUFFICIENT_SCOPE");

    // MCP write tool without ADR-025 Consent Sheet -> 403 CONSENT_REQUIRED
    const noConsentRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.read commerce.write",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "commerce.inventory.adjust",
          arguments: { variant_id: pA.variants[0].id, delta_qty: 5 },
        },
      }),
    });
    assert.equal(noConsentRes.status, 403);
    assert.equal((await noConsentRes.json()).code, "CONSENT_REQUIRED");

    // MCP write tool WITH valid Consent Sheet -> 200
    const withConsentRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.read commerce.write",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "commerce.inventory.adjust",
          arguments: {
            variant_id: pA.variants[0].id,
            delta_qty: 5,
            consent: {
              approved: true,
              consentId: "cns_inv_001",
              orgId: "org_alpha",
              actorId: "usr_alice",
              tool: "commerce.inventory.adjust",
            },
          },
        },
      }),
    });
    assert.equal(withConsentRes.status, 200);
    const withConsentBody = await withConsentRes.json();
    assert.equal(withConsentBody.result.data.on_hand_qty, 16); // 12 - 1 committed + 5 adjusted

    // MCP refund requires step-up MFA (urn:quant:mfa)
    const noMfaRefund = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.write pay.refund",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "commerce.order.refund",
          arguments: {
            order_id: cart.id,
            amount_paise: 47_250,
            consent: { approved: true, consentId: "cns_ref_001", orgId: "org_alpha", actorId: "usr_alice" },
          },
        },
      }),
    });
    assert.equal(noMfaRefund.status, 403);
    assert.equal((await noMfaRefund.json()).code, "STEP_UP_MFA_REQUIRED");

    const mfaRefund = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quant-org": "org_alpha",
        "x-quant-user": "usr_alice",
        "x-quant-scopes": "commerce.write pay.refund",
        "x-quant-acr": "urn:quant:mfa",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "commerce.order.refund",
          arguments: {
            order_id: cart.id,
            amount_paise: 47_250,
            consent: { approved: true, consentId: "cns_ref_001", orgId: "org_alpha", actorId: "usr_alice" },
          },
        },
      }),
    });
    assert.equal(mfaRefund.status, 200);
    assert.equal((await mfaRefund.json()).result.data.status, "PENDING_QUANTPAY_WEBHOOK");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. EE-Strip License Firewall passes on quant-commerce and rejects ENTERPRISE-LICENSE, enterprise/, ee/, and EE packages", () => {
  // Real quant-commerce repo must pass cleanly
  const cleanReport = auditQuantCommerce(REPO_ROOT);
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.violations, null, 2));

  const tempBase = makeTempDir("quant-commerce-fw-");
  const makeFixtureCopy = (name) => {
    const dest = join(tempBase, name);
    mkdirSync(dest, { recursive: true });
    for (const f of ["LICENSE", "NOTICES.txt", "REPO_MANIFEST.json", "README.md", "package.json"]) {
      cpSync(join(REPO_ROOT, f), join(dest, f));
    }
    return dest;
  };

  try {
    // 1. ENTERPRISE-LICENSE file must fail closed
    const entLicDir = makeFixtureCopy("with-ent-license");
    writeFileSync(join(entLicDir, "ENTERPRISE-LICENSE"), "Medusa Enterprise License\n");
    const entLicReport = auditQuantCommerce(entLicDir);
    assert.equal(entLicReport.ok, false);
    assert.ok(entLicReport.violations.some((v) => v.type === "BANNED_ENTERPRISE_LICENSE"));

    // 2. enterprise/ directory must fail closed
    const entDir = makeFixtureCopy("with-enterprise-dir");
    mkdirSync(join(entDir, "services/enterprise"), { recursive: true });
    writeFileSync(join(entDir, "services/enterprise/index.mjs"), "export const paid = true;\n");
    const entDirReport = auditQuantCommerce(entDir);
    assert.equal(entDirReport.ok, false);
    assert.ok(entDirReport.violations.some((v) => v.type === "BANNED_EE_DIRECTORY"));

    // 3. ee/ directory must fail closed
    const eeDir = makeFixtureCopy("with-ee-dir");
    mkdirSync(join(eeDir, "ee"), { recursive: true });
    const eeDirReport = auditQuantCommerce(eeDir);
    assert.equal(eeDirReport.ok, false);
    assert.ok(eeDirReport.violations.some((v) => v.type === "BANNED_EE_DIRECTORY"));

    // 4. @medusajs/enterprise-* dependency in package.json must fail closed
    const eePkgDir = makeFixtureCopy("with-ee-pkg");
    const pkg = JSON.parse(readFileSync(join(eePkgDir, "package.json"), "utf8"));
    pkg.dependencies = { "@medusajs/enterprise-payments": "^2.0.0" };
    writeFileSync(join(eePkgDir, "package.json"), JSON.stringify(pkg, null, 2));
    const eePkgReport = auditQuantCommerce(eePkgDir);
    assert.equal(eePkgReport.ok, false);
    assert.ok(eePkgReport.violations.some((v) => v.type === "BANNED_DEPENDENCY"));

    // 5. AGPL-3.0 package license must fail closed
    const agplDir = makeFixtureCopy("with-agpl");
    const agplPkg = JSON.parse(readFileSync(join(agplDir, "package.json"), "utf8"));
    agplPkg.license = "AGPL-3.0";
    writeFileSync(join(agplDir, "package.json"), JSON.stringify(agplPkg, null, 2));
    const agplReport = auditQuantCommerce(agplDir);
    assert.equal(agplReport.ok, false);
    assert.ok(agplReport.violations.some((v) => v.type === "BANNED_LICENSE"));
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
});

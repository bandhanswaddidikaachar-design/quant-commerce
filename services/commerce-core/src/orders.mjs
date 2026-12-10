/**
 * Cart, Order State Machine & Atomic Inventory Reservation Engine.
 *
 * State machine:
 *   CART -> CHECKOUT_PENDING -> PAID -> FULFILLED | REFUNDED
 *   (also PAID -> REFUNDED)
 *
 * All stock checks and reservations execute inside `BEGIN IMMEDIATE` transactions
 * using conditional `WHERE (on_hand_qty - reserved_qty) >= qty` updates so
 * concurrent checkout requests can never oversell inventory.
 */

import { randomUUID } from "node:crypto";
import { getMerchant } from "./catalog.mjs";
import { assertCurrencyInr, assertNonNegativeInt, assertPositiveInt, assertStateCode, computeLineGst } from "./money.mjs";
import { nowIso, withTransaction } from "./store.mjs";

export const ORDER_STATES = Object.freeze([
  "CART",
  "CHECKOUT_PENDING",
  "PAID",
  "FULFILLED",
  "REFUNDED",
]);

export const ALLOWED_ORDER_TRANSITIONS = new Map([
  ["CART", new Set(["CHECKOUT_PENDING"])],
  ["CHECKOUT_PENDING", new Set(["PAID"])],
  ["PAID", new Set(["FULFILLED", "REFUNDED"])],
  ["FULFILLED", new Set(["REFUNDED"])],
  ["REFUNDED", new Set()],
]);

function generateOrderNumber() {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  return `QC-${suffix}`;
}

export function appendOrderTransition(db, { orderId, fromState, toState, actorId, reason = "", paymentEventId = null, metadata = {} }) {
  const allowedNext = fromState === null ? new Set(["CART"]) : ALLOWED_ORDER_TRANSITIONS.get(fromState);
  if (!allowedNext || !allowedNext.has(toState)) {
    throw Object.assign(
      new Error(`Invalid order state transition: ${fromState ?? "NULL"} -> ${toState}`),
      { status: 409, code: "INVALID_STATE_TRANSITION" },
    );
  }
  const id = `tr_${randomUUID()}`;
  const ts = nowIso();
  db.prepare(
    `INSERT INTO order_state_transitions (id, order_id, from_state, to_state, actor_id, reason, payment_event_id, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, orderId, fromState, toState, actorId, reason, paymentEventId, JSON.stringify(metadata), ts);
  return id;
}

export function getOrder(db, orderId, { orgId } = {}) {
  const row = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
  if (!row) return null;
  if (orgId && row.org_id !== orgId) {
    return null;
  }

  const items = db
    .prepare(`SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at ASC`)
    .all(orderId);

  const reservations = db
    .prepare(`SELECT * FROM inventory_reservations WHERE order_id = ? ORDER BY created_at ASC`)
    .all(orderId);

  const transitions = db
    .prepare(`SELECT * FROM order_state_transitions WHERE order_id = ? ORDER BY seq ASC`)
    .all(orderId)
    .map((t) => ({ ...t, metadata: JSON.parse(t.metadata_json || "{}") }));

  return {
    ...row,
    shipping_address: JSON.parse(row.shipping_address_json || "{}"),
    metadata: JSON.parse(row.metadata_json || "{}"),
    items,
    reservations,
    transitions,
  };
}

export function createCart(db, input) {
  const merchantId = typeof input?.merchant_id === "string" ? input.merchant_id.trim() : "";
  const merchant = getMerchant(db, merchantId);
  if (!merchant) {
    throw Object.assign(new Error(`Merchant "${merchantId}" not found`), {
      status: 404,
      code: "MERCHANT_NOT_FOUND",
    });
  }
  const customerId =
    typeof input?.customer_id === "string" && input.customer_id.trim()
      ? input.customer_id.trim()
      : "cust_guest";
  const buyerStateCode = assertStateCode(input?.buyer_state_code ?? merchant.state_code, "buyer_state_code");
  assertCurrencyInr(input?.currency ?? "INR");
  const shippingAddress =
    input?.shipping_address && typeof input.shipping_address === "object" ? input.shipping_address : {};
  const metadata = input?.metadata && typeof input.metadata === "object" ? input.metadata : {};

  const orderId = `ord_${randomUUID()}`;
  const orderNumber = generateOrderNumber();
  const ts = nowIso();

  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO orders (
         id, order_number, merchant_id, org_id, customer_id, state, buyer_state_code, currency,
         subtotal_paise, discount_paise, cgst_paise, sgst_paise, igst_paise, tax_total_paise, total_paise,
         refunded_paise, payment_status, fulfillment_status, shipping_address_json, metadata_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'CART', ?, 'INR', 0, 0, 0, 0, 0, 0, 0, 0, 'NONE', 'UNFULFILLED', ?, ?, ?, ?)`,
    ).run(
      orderId,
      orderNumber,
      merchant.id,
      merchant.org_id,
      customerId,
      buyerStateCode,
      JSON.stringify(shippingAddress),
      JSON.stringify(metadata),
      ts,
      ts,
    );

    appendOrderTransition(db, {
      orderId,
      fromState: null,
      toState: "CART",
      actorId: customerId,
      reason: "Cart created",
    });

    return getOrder(db, orderId);
  });
}

function recomputeCartTotals(db, orderId) {
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
  const merchant = getMerchant(db, order.merchant_id);
  const items = db.prepare(`SELECT * FROM order_items WHERE order_id = ?`).all(orderId);

  let subtotal = 0;
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  let taxTotal = 0;

  for (const item of items) {
    const variant = db
      .prepare(
        `SELECT v.price_paise, p.gst_rate_bps
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.id = ?`,
      )
      .get(item.variant_id);

    const calc = computeLineGst({
      unitPricePaise: variant.price_paise,
      qty: item.qty,
      gstRateBps: variant.gst_rate_bps,
      merchantStateCode: merchant.state_code,
      buyerStateCode: order.buyer_state_code,
    });

    db.prepare(
      `UPDATE order_items
       SET unit_price_paise = ?, gst_rate_bps = ?, line_subtotal_paise = ?,
           cgst_paise = ?, sgst_paise = ?, igst_paise = ?, line_tax_paise = ?, line_total_paise = ?
       WHERE id = ?`,
    ).run(
      variant.price_paise,
      variant.gst_rate_bps,
      calc.lineSubtotalPaise,
      calc.cgstPaise,
      calc.sgstPaise,
      calc.igstPaise,
      calc.lineTaxPaise,
      calc.lineTotalPaise,
      item.id,
    );

    subtotal += calc.lineSubtotalPaise;
    cgst += calc.cgstPaise;
    sgst += calc.sgstPaise;
    igst += calc.igstPaise;
    taxTotal += calc.lineTaxPaise;
  }

  const discount = Math.min(order.discount_paise, subtotal);
  const total = subtotal - discount + taxTotal;
  const ts = nowIso();

  db.prepare(
    `UPDATE orders
     SET subtotal_paise = ?, discount_paise = ?, cgst_paise = ?, sgst_paise = ?, igst_paise = ?,
         tax_total_paise = ?, total_paise = ?, updated_at = ?
     WHERE id = ?`,
  ).run(subtotal, discount, cgst, sgst, igst, taxTotal, total, ts, orderId);
}

export function addCartItem(db, orderId, input, { orgId } = {}) {
  const variantId = typeof input?.variant_id === "string" ? input.variant_id.trim() : "";
  const qty = assertPositiveInt(input?.qty, "qty");

  return withTransaction(db, () => {
    const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!order) {
      throw Object.assign(new Error(`Order "${orderId}" not found`), { status: 404, code: "ORDER_NOT_FOUND" });
    }
    if (orgId && order.org_id !== orgId) {
      throw Object.assign(new Error("Cross-tenant order access denied"), { status: 403, code: "CROSS_ORG_DENIED" });
    }
    if (order.state !== "CART") {
      throw Object.assign(new Error(`Cannot mutate items when order is in state "${order.state}"`), {
        status: 409,
        code: "ORDER_LOCKED",
      });
    }

    const row = db
      .prepare(
        `SELECT v.*, p.gst_rate_bps, p.title AS product_title, p.merchant_id AS prod_merchant_id,
                i.on_hand_qty, i.reserved_qty
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         JOIN inventory_levels i ON i.variant_id = v.id
         WHERE v.id = ?`,
      )
      .get(variantId);

    if (!row) {
      throw Object.assign(new Error(`Variant "${variantId}" not found`), {
        status: 404,
        code: "VARIANT_NOT_FOUND",
      });
    }
    if (row.merchant_id !== order.merchant_id) {
      throw Object.assign(new Error("Variant belongs to a different merchant than the cart"), {
        status: 409,
        code: "CROSS_MERCHANT_CART_DENIED",
      });
    }

    const existing = db
      .prepare(`SELECT * FROM order_items WHERE order_id = ? AND variant_id = ?`)
      .get(orderId, variantId);
    const nextQty = existing ? existing.qty + qty : qty;

    const available = row.on_hand_qty - row.reserved_qty;
    if (available < nextQty) {
      throw Object.assign(
        new Error(`Insufficient available inventory for SKU "${row.sku}": requested ${nextQty}, available ${available}`),
        { status: 409, code: "INSUFFICIENT_INVENTORY" },
      );
    }

    const merchant = getMerchant(db, order.merchant_id);
    const calc = computeLineGst({
      unitPricePaise: row.price_paise,
      qty: nextQty,
      gstRateBps: row.gst_rate_bps,
      merchantStateCode: merchant.state_code,
      buyerStateCode: order.buyer_state_code,
    });

    const ts = nowIso();
    if (existing) {
      db.prepare(
        `UPDATE order_items
         SET qty = ?, unit_price_paise = ?, gst_rate_bps = ?, line_subtotal_paise = ?,
             cgst_paise = ?, sgst_paise = ?, igst_paise = ?, line_tax_paise = ?, line_total_paise = ?
         WHERE id = ?`,
      ).run(
        nextQty,
        row.price_paise,
        row.gst_rate_bps,
        calc.lineSubtotalPaise,
        calc.cgstPaise,
        calc.sgstPaise,
        calc.igstPaise,
        calc.lineTaxPaise,
        calc.lineTotalPaise,
        existing.id,
      );
    } else {
      db.prepare(
        `INSERT INTO order_items (
           id, order_id, variant_id, product_id, sku, title, qty, unit_price_paise, gst_rate_bps,
           line_subtotal_paise, cgst_paise, sgst_paise, igst_paise, line_tax_paise, line_total_paise, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `oi_${randomUUID()}`,
        orderId,
        variantId,
        row.product_id,
        row.sku,
        `${row.product_title} (${row.title})`,
        nextQty,
        row.price_paise,
        row.gst_rate_bps,
        calc.lineSubtotalPaise,
        calc.cgstPaise,
        calc.sgstPaise,
        calc.igstPaise,
        calc.lineTaxPaise,
        calc.lineTotalPaise,
        ts,
      );
    }

    recomputeCartTotals(db, orderId);
    return getOrder(db, orderId);
  });
}

/**
 * Transitions CART -> CHECKOUT_PENDING and atomically reserves inventory for every line item.
 * If ANY item lacks sufficient unreserved stock, the entire transaction rolls back cleanly.
 */
export function checkoutOrder(db, orderId, { actorId = "buyer", buyer_state_code, discount_paise, orgId } = {}) {
  return withTransaction(db, () => {
    const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!order) {
      throw Object.assign(new Error(`Order "${orderId}" not found`), { status: 404, code: "ORDER_NOT_FOUND" });
    }
    if (orgId && order.org_id !== orgId) {
      throw Object.assign(new Error("Cross-tenant order access denied"), { status: 403, code: "CROSS_ORG_DENIED" });
    }
    if (order.state !== "CART") {
      throw Object.assign(new Error(`Order must be in CART state to checkout (current: ${order.state})`), {
        status: 409,
        code: "INVALID_STATE_TRANSITION",
      });
    }

    const items = db.prepare(`SELECT * FROM order_items WHERE order_id = ?`).all(orderId);
    if (items.length === 0) {
      throw Object.assign(new Error("Cannot checkout an empty cart"), {
        status: 400,
        code: "EMPTY_CART",
      });
    }

    if (buyer_state_code !== undefined) {
      const nextState = assertStateCode(buyer_state_code, "buyer_state_code");
      db.prepare(`UPDATE orders SET buyer_state_code = ? WHERE id = ?`).run(nextState, orderId);
    }
    if (discount_paise !== undefined) {
      const disc = assertNonNegativeInt(discount_paise, "discount_paise");
      db.prepare(`UPDATE orders SET discount_paise = ? WHERE id = ?`).run(disc, orderId);
    }

    recomputeCartTotals(db, orderId);

    const ts = nowIso();
    for (const item of items) {
      // Atomic conditional reservation update — prevents oversell under concurrent checkouts.
      const res = db
        .prepare(
          `UPDATE inventory_levels
           SET reserved_qty = reserved_qty + ?, updated_at = ?
           WHERE variant_id = ? AND (on_hand_qty - reserved_qty) >= ?`,
        )
        .run(item.qty, ts, item.variant_id, item.qty);

      if (res.changes !== 1) {
        const level = db
          .prepare(`SELECT on_hand_qty, reserved_qty FROM inventory_levels WHERE variant_id = ?`)
          .get(item.variant_id);
        const avail = level ? level.on_hand_qty - level.reserved_qty : 0;
        throw Object.assign(
          new Error(`Atomic oversell prevented for SKU "${item.sku}": requested ${item.qty}, available ${avail}`),
          { status: 409, code: "INSUFFICIENT_INVENTORY" },
        );
      }

      db.prepare(
        `INSERT INTO inventory_reservations (id, order_id, variant_id, merchant_id, qty, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?)`,
      ).run(`res_${randomUUID()}`, orderId, item.variant_id, order.merchant_id, item.qty, ts, ts);
    }

    db.prepare(`UPDATE orders SET state = 'CHECKOUT_PENDING', updated_at = ? WHERE id = ?`).run(ts, orderId);
    appendOrderTransition(db, {
      orderId,
      fromState: "CART",
      toState: "CHECKOUT_PENDING",
      actorId,
      reason: "Inventory atomically reserved; awaiting QuantPay settlement",
    });

    return getOrder(db, orderId);
  });
}

export function fulfillOrder(db, orderId, { actorId = "merchant-operator", tracking_ref = null, orgId } = {}) {
  return withTransaction(db, () => {
    const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!order) {
      throw Object.assign(new Error(`Order "${orderId}" not found`), { status: 404, code: "ORDER_NOT_FOUND" });
    }
    if (orgId && order.org_id !== orgId) {
      throw Object.assign(new Error("Cross-tenant order access denied"), { status: 403, code: "CROSS_ORG_DENIED" });
    }
    if (order.state !== "PAID") {
      throw Object.assign(new Error(`Cannot fulfill order in state "${order.state}" (must be PAID)`), {
        status: 409,
        code: "INVALID_STATE_TRANSITION",
      });
    }

    const items = db.prepare(`SELECT * FROM order_items WHERE order_id = ?`).all(orderId);
    const ts = nowIso();
    for (const item of items) {
      db.prepare(`UPDATE inventory_levels SET fulfilled_qty = fulfilled_qty + ?, updated_at = ? WHERE variant_id = ?`).run(
        item.qty,
        ts,
        item.variant_id,
      );
    }

    db.prepare(
      `UPDATE orders
       SET state = 'FULFILLED', fulfillment_status = 'FULFILLED', tracking_ref = ?, updated_at = ?
       WHERE id = ?`,
    ).run(tracking_ref, ts, orderId);

    appendOrderTransition(db, {
      orderId,
      fromState: "PAID",
      toState: "FULFILLED",
      actorId,
      reason: tracking_ref ? `Fulfilled (${tracking_ref})` : "Order fulfilled",
      metadata: tracking_ref ? { tracking_ref } : {},
    });

    return getOrder(db, orderId);
  });
}

/**
 * QuantPay Payment Intent & HMAC-SHA256 Webhook Settlement Contract.
 *
 * Security & correctness guarantees (DESIGN_BUSINESS_APPS §6.2):
 *   - Strict zero PAN/CVV custody: any request containing card fields fails closed (400 PCI_FORBIDDEN_FIELD).
 *   - Payment Intents mirror QuantPay state; verified webhooks are the ONLY path that
 *     advances CHECKOUT_PENDING -> PAID or PAID|FULFILLED -> REFUNDED.
 *   - Header format: `QuantPay-Signature: t=<unix>,v1=<hex>` where v1 = HMAC-SHA256(`${t}.${rawBody}`).
 *   - Constant-time `timingSafeEqual` compare, 300s timestamp replay window, event_id deduplication,
 *     and integer amount/currency tamper verification.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getMerchant } from "./catalog.mjs";
import { assertPositiveInt } from "./money.mjs";
import { appendOrderTransition, getOrder } from "./orders.mjs";
import { nowIso, withTransaction } from "./store.mjs";

const PCI_FORBIDDEN_KEYS = new Set([
  "pan",
  "card_number",
  "cardnumber",
  "cvv",
  "cvc",
  "security_code",
  "expiry_month",
  "expiry_year",
  "track_data",
]);

export const WEBHOOK_TOLERANCE_SECONDS = 300;

export function assertNoPciFields(payload) {
  if (!payload || typeof payload !== "object") return;
  const stack = [payload];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (!curr || typeof curr !== "object") continue;
    if (Array.isArray(curr)) {
      for (const item of curr) stack.push(item);
      continue;
    }
    for (const [k, v] of Object.entries(curr)) {
      if (PCI_FORBIDDEN_KEYS.has(k.toLowerCase())) {
        throw Object.assign(
          new Error(`Forbidden PCI field "${k}" rejected: card data must live exclusively at QuantPay`),
          { status: 400, code: "PCI_FORBIDDEN_FIELD" },
        );
      }
      if (v && typeof v === "object") stack.push(v);
    }
  }
}

export function signQuantPayWebhook(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const signedPayload = `${timestampSec}.${rawBody}`;
  const v1 = createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  return `t=${timestampSec},v1=${v1}`;
}

export function verifyQuantPaySignature({ signatureHeader, rawBody, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = WEBHOOK_TOLERANCE_SECONDS }) {
  if (typeof signatureHeader !== "string" || !signatureHeader.trim()) {
    return { valid: false, reason: "MISSING_SIGNATURE" };
  }
  const parts = Object.fromEntries(
    signatureHeader
      .split(",")
      .map((kv) => kv.trim().split("="))
      .filter(([k, v]) => k && v),
  );
  const tRaw = parts.t;
  const v1 = parts.v1;
  if (!tRaw || !v1 || !/^\d+$/.test(tRaw) || !/^[0-9a-f]{64}$/i.test(v1)) {
    return { valid: false, reason: "MALFORMED_SIGNATURE" };
  }

  const timestampSec = Number(tRaw);
  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return { valid: false, reason: "EXPIRED_WEBHOOK_TIMESTAMP", timestampSec };
  }

  const expectedHex = createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(v1.toLowerCase(), "hex");
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH", timestampSec };
  }

  return { valid: true, timestampSec };
}

export function createQuantPayIntent(db, orderId, { idempotencyKey, methods = ["upi", "card", "netbanking"], payBaseUrl = "https://sandbox.pay.quantrinity.in", orgId } = {}) {
  return withTransaction(db, () => {
    const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
    if (!order) {
      throw Object.assign(new Error(`Order "${orderId}" not found`), { status: 404, code: "ORDER_NOT_FOUND" });
    }
    if (orgId && order.org_id !== orgId) {
      throw Object.assign(new Error("Cross-tenant order access denied"), { status: 403, code: "CROSS_ORG_DENIED" });
    }
    if (order.state !== "CHECKOUT_PENDING") {
      throw Object.assign(
        new Error(`Order must be CHECKOUT_PENDING to create PaymentIntent (current: ${order.state})`),
        { status: 409, code: "INVALID_STATE_TRANSITION" },
      );
    }
    assertPositiveInt(order.total_paise, "total_paise");

    const idemKey =
      typeof idempotencyKey === "string" && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : `qpay_${orderId}`;

    const existing = db.prepare(`SELECT * FROM payment_intents WHERE idempotency_key = ?`).get(idemKey);
    if (existing) {
      if (existing.order_id !== orderId || existing.amount_paise !== order.total_paise) {
        throw Object.assign(new Error("Idempotency-Key conflict on payment_intents"), {
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      return {
        idempotentReplay: true,
        paymentIntent: { ...existing, methods: JSON.parse(existing.methods_json) },
      };
    }

    const merchant = getMerchant(db, order.merchant_id);
    const intentId = `pi_${randomUUID()}`;
    const checkoutUrl = `${payBaseUrl.replace(/\/$/, "")}/checkout/${intentId}`;
    const ts = nowIso();

    db.prepare(
      `INSERT INTO payment_intents (id, order_id, merchant_id, org_id, pay_account_id, amount_paise, currency, methods_json, idempotency_key, status, checkout_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'INR', ?, ?, 'PENDING', ?, ?, ?)`,
    ).run(
      intentId,
      orderId,
      order.merchant_id,
      order.org_id,
      merchant.pay_account_id,
      order.total_paise,
      JSON.stringify(methods),
      idemKey,
      checkoutUrl,
      ts,
      ts,
    );

    db.prepare(
      `UPDATE orders SET payment_intent_id = ?, payment_status = 'INTENT_CREATED', updated_at = ? WHERE id = ?`,
    ).run(intentId, ts, orderId);

    const created = db.prepare(`SELECT * FROM payment_intents WHERE id = ?`).get(intentId);
    return {
      idempotentReplay: false,
      paymentIntent: { ...created, methods: JSON.parse(created.methods_json) },
    };
  });
}

export function processQuantPayWebhook(db, { rawBody, signatureHeader, secret, nowSec = Math.floor(Date.now() / 1000) }) {
  const sigCheck = verifyQuantPaySignature({ signatureHeader, rawBody, secret, nowSec });
  if (!sigCheck.valid) {
    throw Object.assign(new Error(`QuantPay webhook signature verification failed: ${sigCheck.reason}`), {
      status: 401,
      code: sigCheck.reason,
    });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw Object.assign(new Error("Malformed webhook JSON"), { status: 400, code: "INVALID_JSON" });
  }
  assertNoPciFields(event);

  const eventId = typeof event?.id === "string" ? event.id.trim() : "";
  const eventType = typeof event?.type === "string" ? event.type.trim() : "";
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  if (!eventId || !eventType) {
    throw Object.assign(new Error("Webhook event requires id and type"), {
      status: 400,
      code: "INVALID_WEBHOOK_EVENT",
    });
  }

  const payloadSha = createHash("sha256").update(rawBody, "utf8").digest("hex");

  return withTransaction(db, () => {
    const existingEvent = db
      .prepare(`SELECT * FROM quantpay_webhook_events WHERE event_id = ?`)
      .get(eventId);
    if (existingEvent) {
      if (existingEvent.payload_sha256 !== payloadSha) {
        throw Object.assign(new Error(`Webhook event_id "${eventId}" replayed with different payload`), {
          status: 409,
          code: "WEBHOOK_PAYLOAD_CONFLICT",
        });
      }
      return {
        ok: true,
        idempotentReplay: true,
        event_id: eventId,
        event_type: eventType,
        order: existingEvent.order_id ? getOrder(db, existingEvent.order_id) : null,
      };
    }

    const intentId = typeof data.payment_intent_id === "string" ? data.payment_intent_id.trim() : "";
    const intent = db.prepare(`SELECT * FROM payment_intents WHERE id = ?`).get(intentId);
    if (!intent) {
      throw Object.assign(new Error(`PaymentIntent "${intentId}" not found`), {
        status: 404,
        code: "PAYMENT_INTENT_NOT_FOUND",
      });
    }

    const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(intent.order_id);
    const ts = nowIso();

    if (eventType === "payment_intent.captured" || eventType === "payment_intent.succeeded") {
      if (data.currency !== "INR" || data.amount_paise !== intent.amount_paise) {
        throw Object.assign(
          new Error(
            `Webhook amount/currency tamper detected: expected ${intent.amount_paise} INR, got ${data.amount_paise} ${data.currency}`,
          ),
          { status: 422, code: "AMOUNT_OR_CURRENCY_MISMATCH" },
        );
      }
      if (order.state !== "CHECKOUT_PENDING") {
        throw Object.assign(
          new Error(`Cannot capture order "${order.id}" in state "${order.state}"`),
          { status: 409, code: "INVALID_STATE_TRANSITION" },
        );
      }

      const reservations = db
        .prepare(`SELECT * FROM inventory_reservations WHERE order_id = ? AND status = 'RESERVED'`)
        .all(order.id);
      for (const r of reservations) {
        db.prepare(
          `UPDATE inventory_levels
           SET on_hand_qty = on_hand_qty - ?, reserved_qty = reserved_qty - ?, updated_at = ?
           WHERE variant_id = ?`,
        ).run(r.qty, r.qty, ts, r.variant_id);
        db.prepare(`UPDATE inventory_reservations SET status = 'COMMITTED', updated_at = ? WHERE id = ?`).run(ts, r.id);
      }

      db.prepare(`UPDATE payment_intents SET status = 'CAPTURED', updated_at = ? WHERE id = ?`).run(ts, intent.id);
      db.prepare(`UPDATE orders SET state = 'PAID', payment_status = 'CAPTURED', updated_at = ? WHERE id = ?`).run(
        ts,
        order.id,
      );
      appendOrderTransition(db, {
        orderId: order.id,
        fromState: "CHECKOUT_PENDING",
        toState: "PAID",
        actorId: "quantpay:webhook",
        reason: `Captured via ${eventType}`,
        paymentEventId: eventId,
        metadata: { payment_intent_id: intent.id, amount_paise: intent.amount_paise },
      });
    } else if (eventType === "refund.succeeded" || eventType === "payment_intent.refunded") {
      if (data.currency !== "INR") {
        throw Object.assign(new Error(`Invalid refund currency "${data.currency}"`), {
          status: 422,
          code: "AMOUNT_OR_CURRENCY_MISMATCH",
        });
      }
      const refundPaise = assertPositiveInt(data.amount_paise, "amount_paise");
      if (order.state !== "PAID" && order.state !== "FULFILLED") {
        throw Object.assign(
          new Error(`Cannot refund order "${order.id}" in state "${order.state}"`),
          { status: 409, code: "INVALID_STATE_TRANSITION" },
        );
      }
      if (order.refunded_paise + refundPaise > order.total_paise) {
        throw Object.assign(
          new Error(`Refund ${refundPaise} exceeds remaining refundable balance`),
          { status: 422, code: "REFUND_EXCEEDS_TOTAL" },
        );
      }

      const nextRefunded = order.refunded_paise + refundPaise;
      const shouldRestock = Boolean(data.restock) || order.state === "PAID";
      if (nextRefunded === order.total_paise && shouldRestock) {
        const items = db.prepare(`SELECT * FROM order_items WHERE order_id = ?`).all(order.id);
        for (const item of items) {
          db.prepare(`UPDATE inventory_levels SET on_hand_qty = on_hand_qty + ?, updated_at = ? WHERE variant_id = ?`).run(
            item.qty,
            ts,
            item.variant_id,
          );
        }
        db.prepare(`UPDATE inventory_reservations SET status = 'RELEASED', updated_at = ? WHERE order_id = ?`).run(
          ts,
          order.id,
        );
      }

      db.prepare(`UPDATE payment_intents SET status = 'REFUNDED', updated_at = ? WHERE id = ?`).run(ts, intent.id);
      db.prepare(
        `UPDATE orders SET state = 'REFUNDED', payment_status = 'REFUNDED', refunded_paise = ?, updated_at = ? WHERE id = ?`,
      ).run(nextRefunded, ts, order.id);

      appendOrderTransition(db, {
        orderId: order.id,
        fromState: order.state,
        toState: "REFUNDED",
        actorId: "quantpay:webhook",
        reason: `Refunded ${refundPaise} paise via ${eventType}`,
        paymentEventId: eventId,
        metadata: { payment_intent_id: intent.id, refund_paise: refundPaise, restocked: shouldRestock },
      });
    } else {
      throw Object.assign(new Error(`Unsupported QuantPay webhook event type "${eventType}"`), {
        status: 400,
        code: "UNSUPPORTED_WEBHOOK_EVENT",
      });
    }

    db.prepare(
      `INSERT INTO quantpay_webhook_events (event_id, event_type, payment_intent_id, order_id, signature_valid, timestamp_sec, payload_sha256, payload_json, outcome, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'PROCESSED', ?)`,
    ).run(eventId, eventType, intent.id, order.id, sigCheck.timestampSec, payloadSha, rawBody, ts);

    return {
      ok: true,
      idempotentReplay: false,
      event_id: eventId,
      event_type: eventType,
      order: getOrder(db, order.id),
    };
  });
}

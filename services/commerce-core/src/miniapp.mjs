/**
 * QuantChat Mini-App Storefront API Projection (DESIGN_BUSINESS_APPS §6.3).
 *
 * Exposes:
 *   - Strict v1 Mini-App Manifest (`quant.commerce`)
 *   - Lightweight mobile-ready storefront catalog projection (`390x844` webview safe)
 *   - Sanitized order-tracking card projection (zero PAN/CVV/PII leakage)
 */

import { getMerchant, listMerchants, listProducts } from "./catalog.mjs";
import { formatInrFromPaise } from "./money.mjs";
import { getOrder } from "./orders.mjs";

export const QUANTCHAT_MINIAPP_MANIFEST = Object.freeze({
  app_id: "quant.commerce",
  version: "1.0.0",
  entry: "https://commerce.quantrinity.in/mini",
  origins: ["https://commerce.quantrinity.in"],
  capabilities: [
    "commerce.catalog.read",
    "commerce.cart.write",
    "commerce.order.read",
    "pay.request",
  ],
  age_rating: "all",
  privacy_url: "https://commerce.quantrinity.in/privacy",
  permissions: [
    {
      key: "commerce.cart.write",
      title: "Add items to your cart",
      reason: "Builds the cart you see at checkout.",
    },
    {
      key: "pay.request",
      title: "Start a payment",
      reason: "Opens the QuantPay sheet; card data never reaches the Mini-App.",
    },
  ],
});

export function getMiniAppManifest() {
  return QUANTCHAT_MINIAPP_MANIFEST;
}

export function projectMiniAppStorefront(db, { merchantId, q, limit = 50 } = {}) {
  const merchants = merchantId
    ? [getMerchant(db, merchantId)].filter(Boolean)
    : listMerchants(db).filter((m) => m.status === "ACTIVE");

  const merchantMap = new Map(merchants.map((m) => [m.id, m]));
  const products = listProducts(db, {
    merchant_id: merchantId || undefined,
    q: q || undefined,
    status: "ACTIVE",
    limit: Math.min(Math.max(Number(limit) || 50, 1), 100),
  });

  return {
    schema: "quant.chat.miniapp.storefront.v1",
    app_id: QUANTCHAT_MINIAPP_MANIFEST.app_id,
    viewport_hint: "390x844",
    currency: "INR",
    merchants: merchants.map((m) => ({
      id: m.id,
      slug: m.slug,
      name: m.name,
      state_code: m.state_code,
    })),
    items: products.map((p) => {
      const m = merchantMap.get(p.merchant_id) || getMerchant(db, p.merchant_id);
      return {
        product_id: p.id,
        merchant_id: p.merchant_id,
        merchant_name: m?.name ?? "",
        merchant_slug: m?.slug ?? "",
        handle: p.handle,
        title: p.title,
        description: p.description,
        hsn_code: p.hsn_code,
        gst_rate_bps: p.gst_rate_bps,
        variants: p.variants
          .filter((v) => v.status === "ACTIVE")
          .map((v) => ({
            variant_id: v.id,
            sku: v.sku,
            title: v.title,
            price_paise: v.price_paise,
            price_formatted: formatInrFromPaise(v.price_paise),
            available_qty: v.available_qty,
            in_stock: v.available_qty > 0,
          })),
      };
    }),
  };
}

export function projectMiniAppOrderCard(db, orderId, { orgId } = {}) {
  const order = getOrder(db, orderId, { orgId });
  if (!order) {
    throw Object.assign(new Error(`Order "${orderId}" not found`), {
      status: 404,
      code: "ORDER_NOT_FOUND",
    });
  }
  const merchant = getMerchant(db, order.merchant_id);
  return {
    schema: "quant.chat.miniapp.order_card.v1",
    app_id: QUANTCHAT_MINIAPP_MANIFEST.app_id,
    order_id: order.id,
    order_number: order.order_number,
    merchant_name: merchant?.name ?? "",
    state: order.state,
    payment_status: order.payment_status,
    fulfillment_status: order.fulfillment_status,
    tracking_ref: order.tracking_ref ?? null,
    currency: order.currency,
    totals: {
      subtotal_paise: order.subtotal_paise,
      discount_paise: order.discount_paise,
      cgst_paise: order.cgst_paise,
      sgst_paise: order.sgst_paise,
      igst_paise: order.igst_paise,
      tax_total_paise: order.tax_total_paise,
      total_paise: order.total_paise,
      refunded_paise: order.refunded_paise,
      total_formatted: formatInrFromPaise(order.total_paise),
    },
    items: order.items.map((it) => ({
      sku: it.sku,
      title: it.title,
      qty: it.qty,
      unit_price_paise: it.unit_price_paise,
      line_tax_paise: it.line_tax_paise,
      line_total_paise: it.line_total_paise,
      line_total_formatted: formatInrFromPaise(it.line_total_paise),
    })),
  };
}

/**
 * QuantCommerce Core — Zero-Dependency Node 24 ESM HTTP Server (ADR-011, ADR-025, ADR-031).
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { URL } from "node:url";

import { adjustInventory, createProduct, getProduct, listMerchants, listProducts, registerMerchant } from "./catalog.mjs";
import { createCommerceMcpHandler } from "./mcp.mjs";
import { getMiniAppManifest, projectMiniAppOrderCard, projectMiniAppStorefront } from "./miniapp.mjs";
import { addCartItem, checkoutOrder, createCart, fulfillOrder, getOrder } from "./orders.mjs";
import { assertNoPciFields, createQuantPayIntent, processQuantPayWebhook } from "./quantpay.mjs";
import { openStore } from "./store.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-QuantCommerce-Engine", "Medusa-MIT-CE-NoEE");
  res.setHeader("X-QuantCommerce-Currency", "INR_PAISE_INTEGER");
}

function sendJson(res, status, body, extraHeaders = {}) {
  applySecurityHeaders(res);
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readRawBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(
          Object.assign(new Error("Request payload too large"), {
            status: 413,
            code: "PAYLOAD_TOO_LARGE",
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectPromise);
  });
}

async function readJson(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Malformed JSON body"), { status: 400, code: "INVALID_JSON" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("JSON body must be an object"), { status: 400, code: "INVALID_JSON" });
  }
  assertNoPciFields(parsed);
  return parsed;
}

function parseActorFromHeaders(req) {
  const orgHeader = req.headers["x-quant-org"] ?? req.headers["x-quant-tenant"];
  const userHeader = req.headers["x-quant-user"];
  const scopesHeader = req.headers["x-quant-scopes"];
  const acrHeader = req.headers["x-quant-acr"];
  const consentHeader = req.headers["x-quant-consent"];

  let headerConsent;
  if (typeof consentHeader === "string" && consentHeader.trim()) {
    try {
      headerConsent = JSON.parse(consentHeader);
    } catch {
      headerConsent = undefined;
    }
  }

  return {
    actor: {
      orgId: typeof orgHeader === "string" ? orgHeader.trim() : "",
      userId: typeof userHeader === "string" ? userHeader.trim() : "",
      scopes:
        typeof scopesHeader === "string"
          ? scopesHeader
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      acrValues:
        typeof acrHeader === "string"
          ? acrHeader
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
    },
    headerConsent,
  };
}

function sendError(res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  const code = err?.code || "INTERNAL_ERROR";
  sendJson(res, status, {
    error: code,
    code,
    message: err?.message || "Unexpected error",
    ...(err?.details ? { details: err.details } : {}),
  });
}

export function createCommerceServer(options = {}) {
  const dbPath =
    options.dbPath ??
    process.env.QUANT_COMMERCE_DB_PATH ??
    resolve(process.cwd(), "data/quant-commerce.sqlite");
  const db = openStore(dbPath);
  const webhookSecret =
    options.webhookSecret ??
    process.env.QUANT_PAY_WEBHOOK_SECRET ??
    randomBytes(32).toString("hex");
  const payBaseUrl =
    options.payBaseUrl ?? process.env.QUANT_PAY_BASE ?? "https://sandbox.pay.quantrinity.in";
  const mcp = createCommerceMcpHandler(db);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = req.method || "GET";
      const path = url.pathname;

      if (method === "GET" && path === "/healthz") {
        const modeRow = db.prepare("PRAGMA journal_mode;").get();
        return sendJson(res, 200, {
          ok: true,
          service: "quant-commerce/commerce-core",
          engine: "medusa-mit-ce",
          enterprise_stripped: true,
          sqlite_journal_mode: modeRow?.journal_mode || "unknown",
        });
      }

      // Multi-merchant registry
      if (method === "GET" && path === "/v1/merchants") {
        return sendJson(res, 200, { merchants: listMerchants(db) });
      }
      if (method === "POST" && path === "/v1/merchants") {
        const body = await readJson(req);
        const merchant = registerMerchant(db, body);
        return sendJson(res, 201, { merchant });
      }

      // Catalog & inventory
      if (method === "GET" && path === "/v1/products") {
        const products = listProducts(db, {
          merchant_id: url.searchParams.get("merchant_id") || undefined,
          org_id: url.searchParams.get("org_id") || undefined,
          q: url.searchParams.get("q") || undefined,
          status: url.searchParams.get("status") || "ACTIVE",
        });
        return sendJson(res, 200, { products });
      }
      if (method === "POST" && path === "/v1/products") {
        const body = await readJson(req);
        const product = createProduct(db, body);
        return sendJson(res, 201, { product });
      }
      const productGetMatch = /^\/v1\/products\/([^/]+)$/.exec(path);
      if (method === "GET" && productGetMatch) {
        const product = getProduct(db, decodeURIComponent(productGetMatch[1]));
        if (!product) return sendJson(res, 404, { error: "PRODUCT_NOT_FOUND", code: "PRODUCT_NOT_FOUND" });
        return sendJson(res, 200, { product });
      }

      const invAdjustMatch = /^\/v1\/variants\/([^/]+)\/inventory\/adjust$/.exec(path);
      if (method === "POST" && invAdjustMatch) {
        const body = await readJson(req);
        const variant = adjustInventory(db, decodeURIComponent(invAdjustMatch[1]), body);
        return sendJson(res, 200, { variant });
      }

      // Carts & Orders state machine
      if (method === "POST" && path === "/v1/carts") {
        const body = await readJson(req);
        const order = createCart(db, body);
        return sendJson(res, 201, { order });
      }

      const cartItemMatch = /^\/v1\/carts\/([^/]+)\/items$/.exec(path);
      if (method === "POST" && cartItemMatch) {
        const body = await readJson(req);
        const order = addCartItem(db, decodeURIComponent(cartItemMatch[1]), body);
        return sendJson(res, 200, { order });
      }

      const orderGetMatch = /^\/v1\/orders\/([^/]+)$/.exec(path);
      if (method === "GET" && orderGetMatch) {
        const order = getOrder(db, decodeURIComponent(orderGetMatch[1]));
        if (!order) return sendJson(res, 404, { error: "ORDER_NOT_FOUND", code: "ORDER_NOT_FOUND" });
        return sendJson(res, 200, { order });
      }

      const checkoutMatch = /^\/v1\/orders\/([^/]+)\/checkout$/.exec(path);
      if (method === "POST" && checkoutMatch) {
        const body = await readJson(req);
        const orderId = decodeURIComponent(checkoutMatch[1]);
        const reservedOrder = checkoutOrder(db, orderId, body);
        const intentRes = createQuantPayIntent(db, orderId, {
          idempotencyKey:
            typeof req.headers["idempotency-key"] === "string"
              ? req.headers["idempotency-key"]
              : body.idempotency_key,
          methods: body.methods,
          payBaseUrl,
        });
        return sendJson(res, 200, {
          order: getOrder(db, orderId),
          payment_intent: intentRes.paymentIntent,
        });
      }

      const fulfillMatch = /^\/v1\/orders\/([^/]+)\/fulfill$/.exec(path);
      if (method === "POST" && fulfillMatch) {
        const body = await readJson(req);
        const order = fulfillOrder(db, decodeURIComponent(fulfillMatch[1]), body);
        return sendJson(res, 200, { order });
      }

      // QuantPay Webhook settlement
      if (method === "POST" && path === "/v1/quantpay/webhooks") {
        const rawBody = await readRawBody(req);
        const sigHeader = req.headers["quantpay-signature"];
        const result = processQuantPayWebhook(db, {
          rawBody,
          signatureHeader: typeof sigHeader === "string" ? sigHeader : "",
          secret: webhookSecret,
        });
        return sendJson(res, 200, {
          ok: result.ok,
          idempotent_replay: result.idempotentReplay,
          event_id: result.event_id,
          event_type: result.event_type,
          order: result.order,
        });
      }

      // QuantChat Mini-App projection
      if (method === "GET" && path === "/mini/manifest.json") {
        return sendJson(res, 200, getMiniAppManifest());
      }
      if (method === "GET" && path === "/mini/storefront") {
        return sendJson(
          res,
          200,
          projectMiniAppStorefront(db, {
            merchantId: url.searchParams.get("merchant_id") || undefined,
            q: url.searchParams.get("q") || undefined,
            limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 50,
          }),
        );
      }
      const miniOrderMatch = /^\/mini\/orders\/([^/]+)$/.exec(path);
      if (method === "GET" && miniOrderMatch) {
        const card = projectMiniAppOrderCard(db, decodeURIComponent(miniOrderMatch[1]));
        return sendJson(res, 200, card);
      }

      // ADR-025 scoped /mcp endpoints
      if (method === "GET" && path === "/mcp/tools") {
        return sendJson(res, 200, mcp.listTools());
      }
      if (method === "POST" && path === "/mcp") {
        const body = await readJson(req);
        if (body.method === "tools/list") {
          return sendJson(res, 200, {
            jsonrpc: body.jsonrpc || "2.0",
            id: body.id ?? null,
            result: mcp.listTools(),
          });
        }
        if (body.method === "tools/call") {
          const { actor, headerConsent } = parseActorFromHeaders(req);
          const toolName = body.params?.name ?? body.name;
          const args = body.params?.arguments ?? body.arguments ?? {};
          const result = mcp.invokeTool(actor, toolName, args, { headerConsent });
          return sendJson(res, 200, {
            jsonrpc: body.jsonrpc || "2.0",
            id: body.id ?? null,
            result,
          });
        }
        return sendJson(res, 400, { error: "UNSUPPORTED_MCP_METHOD", code: "UNSUPPORTED_MCP_METHOD" });
      }

      return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND", path });
    } catch (err) {
      return sendError(res, err);
    }
  });

  return {
    server,
    db,
    webhookSecret,
    close() {
      return new Promise((resolveClose) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resolveClose();
        });
      });
    },
  };
}

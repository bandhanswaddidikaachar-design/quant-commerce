/**
 * QuantCommerce /mcp Scoped Tool Contract (ADR-025).
 *
 * Enforces:
 *   - Org derived strictly from authenticated QuantID headers/token (never tool args)
 *   - Delegated OAuth scope enforcement (`commerce.read`, `commerce.write`, `pay.refund`)
 *   - Mandatory ADR-025 Consent Sheet approval on all mutating tools
 *   - Step-up MFA (`urn:quant:mfa`) on refund actions
 *   - Immutable `mcp_consent_audit` log with SHA-256 args hash
 */

import { createHash, randomUUID } from "node:crypto";
import { adjustInventory, listProducts } from "./catalog.mjs";
import { formatInrFromPaise } from "./money.mjs";
import { addCartItem, fulfillOrder, getOrder } from "./orders.mjs";
import { nowIso } from "./store.mjs";

export const MCP_TOOLS = Object.freeze([
  {
    name: "commerce.products.search",
    description: "Search active catalog products for the authenticated merchant organization.",
    requiredScopes: ["commerce.read"],
    requiresConsent: false,
    requiresStepUp: false,
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "commerce.orders.get",
    description: "Fetch a tenant-scoped order with integer paise totals, GST breakdown, and state transitions.",
    requiredScopes: ["commerce.read"],
    requiresConsent: false,
    requiresStepUp: false,
    inputSchema: {
      type: "object",
      required: ["order_id"],
      properties: {
        order_id: { type: "string" },
      },
    },
  },
  {
    name: "commerce.inventory.adjust",
    description: "Adjust variant on_hand_qty (requires commerce.write + ADR-025 Consent Sheet).",
    requiredScopes: ["commerce.write"],
    requiresConsent: true,
    requiresStepUp: false,
    inputSchema: {
      type: "object",
      required: ["variant_id", "delta_qty", "consent"],
      properties: {
        variant_id: { type: "string" },
        delta_qty: { type: "integer" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "commerce.cart.add_item",
    description: "Add a variant line item to a CART order (requires commerce.write + ADR-025 Consent Sheet).",
    requiredScopes: ["commerce.write"],
    requiresConsent: true,
    requiresStepUp: false,
    inputSchema: {
      type: "object",
      required: ["order_id", "variant_id", "qty", "consent"],
      properties: {
        order_id: { type: "string" },
        variant_id: { type: "string" },
        qty: { type: "integer", minimum: 1 },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "commerce.order.fulfill",
    description: "Mark a PAID order as FULFILLED (requires commerce.write + ADR-025 Consent Sheet).",
    requiredScopes: ["commerce.write"],
    requiresConsent: true,
    requiresStepUp: false,
    inputSchema: {
      type: "object",
      required: ["order_id", "consent"],
      properties: {
        order_id: { type: "string" },
        tracking_ref: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "commerce.order.refund",
    description:
      "Prepare a QuantPay refund request for a PAID/FULFILLED order (requires commerce.write + pay.refund + Consent Sheet + step-up MFA).",
    requiredScopes: ["commerce.write", "pay.refund"],
    requiresConsent: true,
    requiresStepUp: true,
    inputSchema: {
      type: "object",
      required: ["order_id", "amount_paise", "consent"],
      properties: {
        order_id: { type: "string" },
        amount_paise: { type: "integer", minimum: 1 },
        reason: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
]);

function sha256Canonical(obj) {
  const keys = obj && typeof obj === "object" ? Object.keys(obj).sort() : [];
  const normalized = {};
  for (const k of keys) {
    if (k === "consent") continue;
    normalized[k] = obj[k];
  }
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function assertMcpActor(actor) {
  const orgId = typeof actor?.orgId === "string" ? actor.orgId.trim() : "";
  const userId = typeof actor?.userId === "string" ? actor.userId.trim() : "";
  if (!orgId || !userId) {
    throw Object.assign(new Error("QuantID delegated identity (orgId and userId) is required"), {
      status: 401,
      code: "MISSING_IDENTITY",
    });
  }
  const scopes = Array.isArray(actor?.scopes) ? actor.scopes.filter((s) => typeof s === "string" && s.trim()) : [];
  const acrValues = Array.isArray(actor?.acrValues)
    ? actor.acrValues.filter((s) => typeof s === "string" && s.trim())
    : [];
  return { orgId, userId, scopes, acrValues };
}

function recordAudit(db, { consentId, orgId, actorId, toolName, argsHash, status }) {
  db.prepare(
    `INSERT INTO mcp_consent_audit (id, consent_id, org_id, actor_id, tool_name, args_hash, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`mcpa_${randomUUID()}`, consentId, orgId, actorId, toolName, argsHash, status, nowIso());
}

export function createCommerceMcpHandler(db) {
  return {
    listTools() {
      return {
        protocol: "quant-mcp/2026-01",
        adr: "ADR-025",
        tools: MCP_TOOLS,
      };
    },

    invokeTool(rawActor, toolName, args = {}, { headerConsent } = {}) {
      const actor = assertMcpActor(rawActor);
      const tool = MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        throw Object.assign(new Error(`Unknown MCP tool "${toolName}"`), {
          status: 404,
          code: "UNKNOWN_MCP_TOOL",
        });
      }

      const argsHash = sha256Canonical(args);

      // Never allow tool arguments to override authenticated orgId.
      if (typeof args?.org_id === "string" && args.org_id.trim() && args.org_id.trim() !== actor.orgId) {
        recordAudit(db, {
          consentId: null,
          orgId: actor.orgId,
          actorId: actor.userId,
          toolName: tool.name,
          argsHash,
          status: "DENIED_CROSS_ORG",
        });
        throw Object.assign(new Error("Cross-organization access via tool argument denied (ADR-025)"), {
          status: 403,
          code: "CROSS_ORG_DENIED",
        });
      }

      for (const reqScope of tool.requiredScopes) {
        if (!actor.scopes.includes(reqScope)) {
          recordAudit(db, {
            consentId: null,
            orgId: actor.orgId,
            actorId: actor.userId,
            toolName: tool.name,
            argsHash,
            status: `DENIED_SCOPE_${reqScope}`,
          });
          throw Object.assign(new Error(`Missing required QuantID delegated scope "${reqScope}"`), {
            status: 403,
            code: "INSUFFICIENT_SCOPE",
            details: { requiredScope: reqScope, grantedScopes: actor.scopes },
          });
        }
      }

      if (tool.requiresStepUp && !actor.acrValues.includes("urn:quant:mfa")) {
        recordAudit(db, {
          consentId: null,
          orgId: actor.orgId,
          actorId: actor.userId,
          toolName: tool.name,
          argsHash,
          status: "DENIED_STEP_UP_REQUIRED",
        });
        throw Object.assign(new Error(`Step-up MFA (urn:quant:mfa) required for "${tool.name}"`), {
          status: 403,
          code: "STEP_UP_MFA_REQUIRED",
        });
      }

      let consentId = null;
      if (tool.requiresConsent) {
        const consent = args?.consent ?? headerConsent;
        const valid =
          consent &&
          typeof consent === "object" &&
          consent.approved === true &&
          typeof consent.consentId === "string" &&
          consent.consentId.trim().length > 0 &&
          (!consent.orgId || consent.orgId === actor.orgId) &&
          (!consent.actorId || consent.actorId === actor.userId) &&
          (!consent.tool || consent.tool === tool.name) &&
          (!consent.argsHash || consent.argsHash === argsHash);

        if (!valid) {
          recordAudit(db, {
            consentId: null,
            orgId: actor.orgId,
            actorId: actor.userId,
            toolName: tool.name,
            argsHash,
            status: "DENIED_CONSENT_REQUIRED",
          });
          throw Object.assign(
            new Error(`ADR-025 Consent Sheet approval required before executing "${tool.name}"`),
            {
              status: 403,
              code: "CONSENT_REQUIRED",
              details: {
                consentSheet: {
                  adr: "ADR-025",
                  tool: tool.name,
                  orgId: actor.orgId,
                  actorId: actor.userId,
                  argsHash,
                },
              },
            },
          );
        }
        consentId = consent.consentId.trim();
      }

      const traceId = `trc_${randomUUID()}`;
      let data;
      let summary;

      switch (tool.name) {
        case "commerce.products.search": {
          const products = listProducts(db, {
            org_id: actor.orgId,
            q: typeof args?.q === "string" ? args.q : undefined,
            limit: args?.limit ?? 50,
          });
          data = {
            org_id: actor.orgId,
            products: products.map((p) => ({
              id: p.id,
              title: p.title,
              handle: p.handle,
              gst_rate_bps: p.gst_rate_bps,
              variants: p.variants.map((v) => ({
                id: v.id,
                sku: v.sku,
                price_paise: v.price_paise,
                price_formatted: formatInrFromPaise(v.price_paise),
                available_qty: v.available_qty,
              })),
            })),
          };
          summary = `Found ${products.length} product(s) for org ${actor.orgId}.`;
          break;
        }
        case "commerce.orders.get": {
          const order = getOrder(db, String(args?.order_id || ""), { orgId: actor.orgId });
          if (!order) {
            throw Object.assign(new Error("Order not found in authenticated organization"), {
              status: 404,
              code: "ORDER_NOT_FOUND",
            });
          }
          data = {
            ...order,
            total_formatted: formatInrFromPaise(order.total_paise),
          };
          summary = `Order ${order.order_number} (${order.state}) — ${formatInrFromPaise(order.total_paise)}.`;
          break;
        }
        case "commerce.inventory.adjust": {
          const updated = adjustInventory(db, String(args?.variant_id || ""), {
            delta_qty: args?.delta_qty,
            org_id: actor.orgId,
          });
          data = updated;
          summary = `Adjusted SKU ${updated.sku} on_hand_qty to ${updated.on_hand_qty} (available: ${updated.available_qty}).`;
          break;
        }
        case "commerce.cart.add_item": {
          const order = addCartItem(
            db,
            String(args?.order_id || ""),
            { variant_id: args?.variant_id, qty: args?.qty },
            { orgId: actor.orgId },
          );
          data = order;
          summary = `Updated cart ${order.order_number} total to ${formatInrFromPaise(order.total_paise)}.`;
          break;
        }
        case "commerce.order.fulfill": {
          const order = fulfillOrder(db, String(args?.order_id || ""), {
            actorId: `mcp:${actor.userId}`,
            tracking_ref: args?.tracking_ref ?? null,
            orgId: actor.orgId,
          });
          data = order;
          summary = `Fulfilled order ${order.order_number}.`;
          break;
        }
        case "commerce.order.refund": {
          const order = getOrder(db, String(args?.order_id || ""), { orgId: actor.orgId });
          if (!order) {
            throw Object.assign(new Error("Order not found in authenticated organization"), {
              status: 404,
              code: "ORDER_NOT_FOUND",
            });
          }
          if (order.state !== "PAID" && order.state !== "FULFILLED") {
            throw Object.assign(new Error(`Cannot initiate refund in state "${order.state}"`), {
              status: 409,
              code: "INVALID_STATE_TRANSITION",
            });
          }
          data = {
            order_id: order.id,
            payment_intent_id: order.payment_intent_id,
            refund_amount_paise: args.amount_paise,
            refund_amount_formatted: formatInrFromPaise(args.amount_paise),
            status: "PENDING_QUANTPAY_WEBHOOK",
          };
          summary = `Queued QuantPay refund of ${formatInrFromPaise(args.amount_paise)} for order ${order.order_number}.`;
          break;
        }
        default:
          throw Object.assign(new Error(`Unhandled tool "${tool.name}"`), { status: 500 });
      }

      recordAudit(db, {
        consentId,
        orgId: actor.orgId,
        actorId: actor.userId,
        toolName: tool.name,
        argsHash,
        status: "EXECUTED",
      });

      return {
        summary,
        data,
        links: [],
        trace_id: traceId,
      };
    },
  };
}

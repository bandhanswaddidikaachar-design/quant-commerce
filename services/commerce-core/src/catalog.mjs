/**
 * Multi-Merchant Catalog & Inventory Engine (Medusa MIT CE semantics).
 */

import { randomUUID } from "node:crypto";
import {
  assertCurrencyInr,
  assertGstRateBps,
  assertNonNegativeInt,
  assertPositiveInt,
  assertStateCode,
} from "./money.mjs";
import { nowIso, withTransaction } from "./store.mjs";

export function registerMerchant(db, input) {
  const orgId = typeof input?.org_id === "string" ? input.org_id.trim() : "";
  const slug = typeof input?.slug === "string" ? input.slug.trim().toLowerCase() : "";
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const payAccountId =
    typeof input?.pay_account_id === "string" && input.pay_account_id.trim()
      ? input.pay_account_id.trim()
      : `qpay_acct_${slug || randomUUID().slice(0, 8)}`;

  if (!orgId || !slug || !name) {
    throw Object.assign(new Error("org_id, slug, and name are required"), {
      status: 400,
      code: "INVALID_MERCHANT_INPUT",
    });
  }
  const stateCode = assertStateCode(input?.state_code ?? "27", "state_code");
  const gstin = typeof input?.gstin === "string" ? input.gstin.trim().toUpperCase() : null;

  const ts = nowIso();
  const id = `mrc_${randomUUID()}`;

  try {
    db.prepare(
      `INSERT INTO merchants (id, org_id, slug, name, gstin, state_code, pay_account_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
    ).run(id, orgId, slug, name, gstin, stateCode, payAccountId, ts, ts);
  } catch (err) {
    if (/UNIQUE constraint/i.test(err.message)) {
      throw Object.assign(new Error("Merchant with org_id or slug already exists"), {
        status: 409,
        code: "MERCHANT_ALREADY_EXISTS",
      });
    }
    throw err;
  }

  return getMerchant(db, id);
}

export function getMerchant(db, merchantId) {
  return db.prepare(`SELECT * FROM merchants WHERE id = ?`).get(merchantId) || null;
}

export function getMerchantByOrg(db, orgId) {
  return db.prepare(`SELECT * FROM merchants WHERE org_id = ?`).get(orgId) || null;
}

export function listMerchants(db) {
  return db.prepare(`SELECT * FROM merchants ORDER BY created_at ASC`).all();
}

export function createProduct(db, input) {
  const merchantId = typeof input?.merchant_id === "string" ? input.merchant_id.trim() : "";
  const merchant = getMerchant(db, merchantId);
  if (!merchant) {
    throw Object.assign(new Error(`Merchant "${merchantId}" not found`), {
      status: 404,
      code: "MERCHANT_NOT_FOUND",
    });
  }

  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const handle =
    typeof input?.handle === "string" && input.handle.trim()
      ? input.handle.trim().toLowerCase()
      : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!title || !handle) {
    throw Object.assign(new Error("title and handle are required"), {
      status: 400,
      code: "INVALID_PRODUCT_INPUT",
    });
  }

  const gstRateBps = assertGstRateBps(input?.gst_rate_bps ?? 1800);
  const hsnCode = typeof input?.hsn_code === "string" && input.hsn_code.trim() ? input.hsn_code.trim() : "9983";
  const description = typeof input?.description === "string" ? input.description : "";
  const status = input?.status && ["DRAFT", "ACTIVE", "ARCHIVED"].includes(input.status) ? input.status : "ACTIVE";
  const metadataJson = JSON.stringify(input?.metadata && typeof input.metadata === "object" ? input.metadata : {});

  const ts = nowIso();
  const productId = `prod_${randomUUID()}`;

  return withTransaction(db, () => {
    try {
      db.prepare(
        `INSERT INTO products (id, merchant_id, org_id, handle, title, description, hsn_code, gst_rate_bps, status, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        productId,
        merchant.id,
        merchant.org_id,
        handle,
        title,
        description,
        hsnCode,
        gstRateBps,
        status,
        metadataJson,
        ts,
        ts,
      );
    } catch (err) {
      if (/UNIQUE constraint/i.test(err.message)) {
        throw Object.assign(new Error(`Product handle "${handle}" already exists for merchant`), {
          status: 409,
          code: "DUPLICATE_PRODUCT_HANDLE",
        });
      }
      throw err;
    }

    const variantsInput = Array.isArray(input?.variants) ? input.variants : [];
    for (const v of variantsInput) {
      insertVariantWithInventory(db, {
        productId,
        merchant,
        input: v,
        ts,
      });
    }

    return getProduct(db, productId);
  });
}

function insertVariantWithInventory(db, { productId, merchant, input, ts }) {
  const sku = typeof input?.sku === "string" ? input.sku.trim() : "";
  const title = typeof input?.title === "string" ? input.title.trim() : "Default";
  if (!sku) {
    throw Object.assign(new Error("Variant sku is required"), {
      status: 400,
      code: "INVALID_VARIANT_INPUT",
    });
  }
  const pricePaise = assertPositiveInt(input?.price_paise, "price_paise");
  const compareAtPaise =
    input?.compare_at_paise === undefined || input?.compare_at_paise === null
      ? null
      : assertPositiveInt(input.compare_at_paise, "compare_at_paise");
  if (compareAtPaise !== null && compareAtPaise < pricePaise) {
    throw Object.assign(new Error("compare_at_paise must be >= price_paise"), {
      status: 400,
      code: "INVALID_COMPARE_AT_PRICE",
    });
  }
  assertCurrencyInr(input?.currency ?? "INR");
  const initialQty = assertNonNegativeInt(input?.on_hand_qty ?? 0, "on_hand_qty");
  const attributesJson = JSON.stringify(
    input?.attributes && typeof input.attributes === "object" ? input.attributes : {},
  );

  const variantId = `var_${randomUUID()}`;
  try {
    db.prepare(
      `INSERT INTO product_variants (id, product_id, merchant_id, org_id, sku, title, price_paise, compare_at_paise, currency, attributes_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, 'ACTIVE', ?, ?)`,
    ).run(variantId, productId, merchant.id, merchant.org_id, sku, title, pricePaise, compareAtPaise, attributesJson, ts, ts);
  } catch (err) {
    if (/UNIQUE constraint/i.test(err.message)) {
      throw Object.assign(new Error(`SKU "${sku}" already exists for merchant`), {
        status: 409,
        code: "DUPLICATE_SKU",
      });
    }
    throw err;
  }

  db.prepare(
    `INSERT INTO inventory_levels (variant_id, merchant_id, org_id, on_hand_qty, reserved_qty, fulfilled_qty, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, ?)`,
  ).run(variantId, merchant.id, merchant.org_id, initialQty, ts);

  return variantId;
}

export function addVariant(db, productId, input) {
  const product = db.prepare(`SELECT * FROM products WHERE id = ?`).get(productId);
  if (!product) {
    throw Object.assign(new Error(`Product "${productId}" not found`), {
      status: 404,
      code: "PRODUCT_NOT_FOUND",
    });
  }
  const merchant = getMerchant(db, product.merchant_id);
  const ts = nowIso();
  return withTransaction(db, () => {
    const variantId = insertVariantWithInventory(db, { productId, merchant, input, ts });
    return getVariant(db, variantId);
  });
}

export function getVariant(db, variantId) {
  const row = db
    .prepare(
      `SELECT v.*, i.on_hand_qty, i.reserved_qty, i.fulfilled_qty,
              (i.on_hand_qty - i.reserved_qty) AS available_qty
       FROM product_variants v
       JOIN inventory_levels i ON i.variant_id = v.id
       WHERE v.id = ?`,
    )
    .get(variantId);
  if (!row) return null;
  return {
    ...row,
    attributes: JSON.parse(row.attributes_json || "{}"),
  };
}

export function getProduct(db, productId) {
  const prod = db.prepare(`SELECT * FROM products WHERE id = ?`).get(productId);
  if (!prod) return null;
  const variants = db
    .prepare(
      `SELECT v.*, i.on_hand_qty, i.reserved_qty, i.fulfilled_qty,
              (i.on_hand_qty - i.reserved_qty) AS available_qty
       FROM product_variants v
       JOIN inventory_levels i ON i.variant_id = v.id
       WHERE v.product_id = ?
       ORDER BY v.created_at ASC`,
    )
    .all(productId)
    .map((v) => ({
      ...v,
      attributes: JSON.parse(v.attributes_json || "{}"),
    }));
  return {
    ...prod,
    metadata: JSON.parse(prod.metadata_json || "{}"),
    variants,
  };
}

export function listProducts(db, { merchant_id, org_id, q, status = "ACTIVE", limit = 100 } = {}) {
  const clauses = [];
  const params = [];
  if (merchant_id) {
    clauses.push("merchant_id = ?");
    params.push(merchant_id);
  }
  if (org_id) {
    clauses.push("org_id = ?");
    params.push(org_id);
  }
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (q && typeof q === "string" && q.trim()) {
    clauses.push("(LOWER(title) LIKE ? OR LOWER(description) LIKE ? OR LOWER(handle) LIKE ?)");
    const like = `%${q.trim().toLowerCase()}%`;
    params.push(like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 100);
  params.push(safeLimit);

  const rows = db
    .prepare(`SELECT id FROM products ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params);
  return rows.map((r) => getProduct(db, r.id));
}

export function adjustInventory(db, variantId, { delta_qty, org_id }) {
  if (typeof delta_qty !== "number" || !Number.isSafeInteger(delta_qty) || delta_qty === 0) {
    throw Object.assign(new Error("delta_qty must be a non-zero safe integer"), {
      status: 400,
      code: "INVALID_INVENTORY_DELTA",
    });
  }

  return withTransaction(db, () => {
    const level = db.prepare(`SELECT * FROM inventory_levels WHERE variant_id = ?`).get(variantId);
    if (!level) {
      throw Object.assign(new Error(`Inventory for variant "${variantId}" not found`), {
        status: 404,
        code: "VARIANT_NOT_FOUND",
      });
    }
    if (org_id && level.org_id !== org_id) {
      throw Object.assign(new Error("Cross-tenant inventory mutation denied"), {
        status: 403,
        code: "CROSS_ORG_DENIED",
      });
    }
    const nextOnHand = level.on_hand_qty + delta_qty;
    if (nextOnHand < level.reserved_qty) {
      throw Object.assign(
        new Error(
          `Cannot reduce on_hand_qty (${level.on_hand_qty}) below reserved_qty (${level.reserved_qty})`,
        ),
        { status: 409, code: "INVENTORY_BELOW_RESERVED" },
      );
    }
    const ts = nowIso();
    db.prepare(`UPDATE inventory_levels SET on_hand_qty = ?, updated_at = ? WHERE variant_id = ?`).run(
      nextOnHand,
      ts,
      variantId,
    );
    return getVariant(db, variantId);
  });
}

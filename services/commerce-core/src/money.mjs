/**
 * Exact integer money (paise) and Indian GST tax math via BigInt.
 *
 * Rules:
 *   - Zero floating-point arithmetic anywhere in pricing or tax paths.
 *   - 1 INR = 100 paise. Only INR is accepted in v1.
 *   - GST rates are integer basis points (0, 500, 1200, 1800, 2800).
 *   - Intra-state (merchant.state_code === buyer_state_code) -> CGST + SGST (exact split preserving odd paise).
 *   - Inter-state (merchant.state_code !== buyer_state_code) -> IGST.
 */

export const ALLOWED_GST_SLABS_BPS = new Set([0, 500, 1200, 1800, 2800]);

export function assertPositiveInt(value, field = "amount_paise") {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw Object.assign(new Error(`${field} must be a positive safe integer`), {
      status: 400,
      code: "INVALID_INTEGER_AMOUNT",
    });
  }
  return value;
}

export function assertNonNegativeInt(value, field = "amount_paise") {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error(`${field} must be a non-negative safe integer`), {
      status: 400,
      code: "INVALID_INTEGER_AMOUNT",
    });
  }
  return value;
}

export function assertCurrencyInr(currency = "INR") {
  if (currency !== "INR") {
    throw Object.assign(new Error(`Unsupported currency "${currency}"; only INR is supported in v1`), {
      status: 400,
      code: "UNSUPPORTED_CURRENCY",
    });
  }
  return "INR";
}

export function assertGstRateBps(bps) {
  assertNonNegativeInt(bps, "gst_rate_bps");
  if (!ALLOWED_GST_SLABS_BPS.has(bps)) {
    throw Object.assign(
      new Error(`Invalid gst_rate_bps ${bps}; allowed GST slabs are 0, 500, 1200, 1800, 2800`),
      { status: 400, code: "INVALID_GST_SLAB" },
    );
  }
  return bps;
}

export function assertStateCode(code, field = "state_code") {
  if (typeof code !== "string" || !/^[0-9A-Z]{2}$/.test(code.trim().toUpperCase())) {
    throw Object.assign(new Error(`${field} must be a 2-character Indian state code (e.g. "27", "29")`), {
      status: 400,
      code: "INVALID_STATE_CODE",
    });
  }
  return code.trim().toUpperCase();
}

export function formatInrFromPaise(paise) {
  assertNonNegativeInt(paise, "paise");
  const rupees = Math.floor(paise / 100);
  const rem = String(paise % 100).padStart(2, "0");
  return `₹${rupees}.${rem}`;
}

/**
 * Computes exact integer GST line totals using half-up integer rounding:
 *   tax = floor((subtotal * gst_rate_bps + 5000) / 10000)
 */
export function computeLineGst({ unitPricePaise, qty, gstRateBps, merchantStateCode, buyerStateCode }) {
  assertPositiveInt(unitPricePaise, "unit_price_paise");
  assertPositiveInt(qty, "qty");
  assertGstRateBps(gstRateBps);
  const mState = assertStateCode(merchantStateCode, "merchant_state_code");
  const bState = assertStateCode(buyerStateCode, "buyer_state_code");

  const lineSubtotal = BigInt(unitPricePaise) * BigInt(qty);
  const tax = (lineSubtotal * BigInt(gstRateBps) + 5_000n) / 10_000n;

  let cgst = 0n;
  let sgst = 0n;
  let igst = 0n;
  if (mState === bState) {
    cgst = tax / 2n;
    sgst = tax - cgst;
  } else {
    igst = tax;
  }

  const lineTotal = lineSubtotal + tax;
  return {
    lineSubtotalPaise: Number(lineSubtotal),
    cgstPaise: Number(cgst),
    sgstPaise: Number(sgst),
    igstPaise: Number(igst),
    lineTaxPaise: Number(tax),
    lineTotalPaise: Number(lineTotal),
    supplyType: mState === bState ? "INTRA_STATE" : "INTER_STATE",
  };
}

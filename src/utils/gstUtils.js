const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/**
 * Validates an Indian 15-character GSTIN string (empty is allowed when not configured).
 */
const isValidGstin = (gstin) => {
  if (!gstin || String(gstin).trim() === "") return true;
  return GSTIN_REGEX.test(String(gstin).trim().toUpperCase());
};

/**
 * Calculates GST breakdown (taxable amount, CGST, SGST, IGST, total tax, grand total).
 *
 * @param {object} params
 * @param {number} params.amount - Base or inclusive payment amount
 * @param {number} [params.gstRate=0] - Tax percentage (e.g. 0, 5, 12, 18, 28)
 * @param {"intra"|"inter"} [params.gstType="intra"] - Intra-state (CGST+SGST) or Inter-state (IGST)
 * @param {boolean} [params.taxInclusive=true] - Whether `amount` already includes GST
 */
const calculateGstBreakdown = ({
  amount,
  gstRate = 0,
  gstType = "intra",
  taxInclusive = true,
}) => {
  const numericAmount = Math.max(0, round2(Number(amount) || 0));
  const rate = Math.max(0, Math.min(100, Number(gstRate) || 0));
  const normalizedType = gstType === "inter" ? "inter" : "intra";

  if (rate === 0 || numericAmount === 0) {
    return {
      taxableAmount: numericAmount,
      gstRate: rate,
      gstType: normalizedType,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      totalTax: 0,
      totalAmount: numericAmount,
    };
  }

  let taxableAmount;
  let totalTax;
  let totalAmount;

  if (taxInclusive) {
    taxableAmount = round2(numericAmount / (1 + rate / 100));
    totalTax = round2(numericAmount - taxableAmount);
    totalAmount = numericAmount;
  } else {
    taxableAmount = numericAmount;
    totalTax = round2((numericAmount * rate) / 100);
    totalAmount = round2(taxableAmount + totalTax);
  }

  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;

  if (normalizedType === "inter") {
    igstAmount = totalTax;
  } else {
    cgstAmount = round2(totalTax / 2);
    sgstAmount = round2(totalTax - cgstAmount);
  }

  return {
    taxableAmount,
    gstRate: rate,
    gstType: normalizedType,
    cgstAmount,
    sgstAmount,
    igstAmount,
    totalTax,
    totalAmount,
  };
};

/**
 * Fetches saved GST configuration for a gym from the `settings` table.
 */
const getGymGstConfig = async (dbClient, gymId) => {
  const fallback = {
    gstin: "",
    defaultTaxRate: 18,
    taxInclusive: true,
    defaultGstType: "intra",
  };
  if (!gymId) return fallback;

  try {
    const res = await dbClient.query(
      `SELECT value FROM settings WHERE gym_id = $1 AND key = 'gst_config' LIMIT 1`,
      [gymId]
    );
    if (res.rows.length === 0 || !res.rows[0].value) return fallback;
    const parsed =
      typeof res.rows[0].value === "string"
        ? JSON.parse(res.rows[0].value)
        : res.rows[0].value;
    return {
      gstin: parsed.gstin || "",
      defaultTaxRate:
        parsed.defaultTaxRate !== undefined ? Number(parsed.defaultTaxRate) : 18,
      taxInclusive:
        parsed.taxInclusive !== undefined ? Boolean(parsed.taxInclusive) : true,
      defaultGstType: parsed.defaultGstType === "inter" ? "inter" : "intra",
    };
  } catch {
    return fallback;
  }
};

module.exports = {
  isValidGstin,
  calculateGstBreakdown,
  getGymGstConfig,
};

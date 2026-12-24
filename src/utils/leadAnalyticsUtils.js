/**
 * Lead source classification, status bucketing, month-wise formatting,
 * and conversion / ROI calculation helpers.
 */

const SOURCE_CATEGORIES = {
  internal_direct: {
    key: "internal_direct",
    label: "Internal Team Referrals & Direct Leads",
    shortLabel: "Internal & Direct",
    sources: ["Walk-in", "Referral", "Member Referral", "Staff Referral", "Direct", "Phone Inquiry"],
  },
  paid_marketing: {
    key: "paid_marketing",
    label: "Paid Marketing Campaigns & Ads",
    shortLabel: "Paid Marketing",
    sources: ["Instagram Ads", "Facebook Ads", "Google Ads", "Meta Ads", "YouTube Ads", "Paid Ads", "Influencer", "Print / Flyer"],
  },
  organic_external: {
    key: "organic_external",
    label: "Organic Leads & Other External Sources",
    shortLabel: "Organic & External",
    sources: ["Website", "Social Media", "Google Search", "Organic", "Event / Partner", "Other"],
  },
};

const VALID_SOURCE_CATEGORIES = new Set(Object.keys(SOURCE_CATEGORIES));

/**
 * Classifies a lead into one of the three canonical source categories:
 * - internal_direct
 * - paid_marketing
 * - organic_external
 */
const classifyLeadSource = (source, explicitCategory = null) => {
  if (explicitCategory && VALID_SOURCE_CATEGORIES.has(String(explicitCategory).trim())) {
    return String(explicitCategory).trim();
  }

  const s = String(source || "").trim().toLowerCase();
  if (!s) return "organic_external";

  if (
    s.includes("referral") ||
    s.includes("walk-in") ||
    s.includes("walk in") ||
    s.includes("walkin") ||
    s.includes("direct") ||
    s.includes("staff") ||
    s.includes("internal") ||
    s.includes("phone")
  ) {
    return "internal_direct";
  }

  if (
    s.includes("ad") ||
    s.includes("paid") ||
    s.includes("campaign") ||
    s.includes("sponsored") ||
    s.includes("meta") ||
    s.includes("ppc") ||
    s.includes("influencer") ||
    s.includes("flyer") ||
    s.includes("print") ||
    s.includes("banner") ||
    s.includes("hoarding")
  ) {
    return "paid_marketing";
  }

  return "organic_external";
};

/**
 * Normalizes a lead status into one of: 'converted', 'lost', 'pending'.
 */
const classifyLeadStatus = (status) => {
  const s = String(status || "").trim().toLowerCase();
  if (s === "converted") return "converted";
  if (s === "lost") return "lost";
  return "pending";
};

/**
 * Returns YYYY-MM for the previous calendar month relative to `refDate`.
 */
const getPreviousMonthKey = (refDate = new Date()) => {
  const d = new Date(refDate);
  let year = d.getFullYear();
  let month = d.getMonth(); // 0-indexed current month; so 0 = Jan -> prev is Dec of year-1
  if (month === 0) {
    year -= 1;
    month = 12;
  }
  return `${year}-${String(month).padStart(2, "0")}`;
};

/**
 * Validates and normalizes a YYYY-MM string. Returns null if invalid.
 */
const normalizeMonthKey = (val) => {
  if (!val) return null;
  const str = String(val).trim();
  const match = /^(\d{4})-(\d{2})$/.exec(str);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return str;
};

/**
 * Formats YYYY-MM (e.g., "2026-11") into a human label ("Nov 2026").
 */
const formatMonthLabel = (monthKey) => {
  const normalized = normalizeMonthKey(monthKey);
  if (!normalized) return monthKey || "";
  const [y, m] = normalized.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, 1));
  return date.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
};

/**
 * Generates an ordered ascending list of `count` YYYY-MM keys ending at `endMonthKey`.
 */
const getMonthSequence = (endMonthKey, count = 6) => {
  const normalized = normalizeMonthKey(endMonthKey) || getPreviousMonthKey();
  const [endY, endM] = normalized.split("-").map(Number);
  const totalMonths = Math.max(1, Math.min(24, Number(count) || 6));
  const result = [];
  for (let i = totalMonths - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(endY, endM - 1 - i, 1));
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    result.push(`${y}-${m}`);
  }
  return result;
};

const calculateRate = (numerator, denominator) => {
  const num = Number(numerator) || 0;
  const den = Number(denominator) || 0;
  if (den <= 0) return 0;
  return Number(((num / den) * 100).toFixed(2));
};

const calculateROI = (revenue, expenditure) => {
  const rev = Number(revenue) || 0;
  const exp = Number(expenditure) || 0;
  if (exp <= 0) return null;
  return Number((((rev - exp) / exp) * 100).toFixed(2));
};

module.exports = {
  SOURCE_CATEGORIES,
  VALID_SOURCE_CATEGORIES,
  classifyLeadSource,
  classifyLeadStatus,
  getPreviousMonthKey,
  normalizeMonthKey,
  formatMonthLabel,
  getMonthSequence,
  calculateRate,
  calculateROI,
};

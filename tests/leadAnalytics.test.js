const test = require("node:test");
const assert = require("node:assert/strict");

const {
  classifyLeadSource,
  classifyLeadStatus,
  getPreviousMonthKey,
  normalizeMonthKey,
  getMonthSequence,
  calculateRate,
  calculateROI,
} = require("../src/utils/leadAnalyticsUtils");

const pool = require("../src/config/db");
const { getLeadAnalytics, createCampaign } = require("../src/controllers/leadAnalyticsController");

test("classifyLeadSource separates internal/direct, paid marketing, and organic/external sources", () => {
  assert.equal(classifyLeadSource("Walk-in"), "internal_direct");
  assert.equal(classifyLeadSource("Member Referral"), "internal_direct");
  assert.equal(classifyLeadSource("Staff Referral"), "internal_direct");
  assert.equal(classifyLeadSource("Direct"), "internal_direct");

  assert.equal(classifyLeadSource("Instagram Ads"), "paid_marketing");
  assert.equal(classifyLeadSource("Google Ads"), "paid_marketing");
  assert.equal(classifyLeadSource("Meta Ads"), "paid_marketing");
  assert.equal(classifyLeadSource("Paid Campaign"), "paid_marketing");

  assert.equal(classifyLeadSource("Website"), "organic_external");
  assert.equal(classifyLeadSource("Google Search"), "organic_external");
  assert.equal(classifyLeadSource("Social Media"), "organic_external");
  assert.equal(classifyLeadSource(null), "organic_external");

  // Explicit category overrides heuristic
  assert.equal(classifyLeadSource("Website", "paid_marketing"), "paid_marketing");
});

test("classifyLeadStatus buckets converted, lost, and pending statuses", () => {
  assert.equal(classifyLeadStatus("Converted"), "converted");
  assert.equal(classifyLeadStatus("converted"), "converted");
  assert.equal(classifyLeadStatus("Lost"), "lost");
  assert.equal(classifyLeadStatus("lost"), "lost");
  assert.equal(classifyLeadStatus("New"), "pending");
  assert.equal(classifyLeadStatus("trial_scheduled"), "pending");
  assert.equal(classifyLeadStatus("Follow-up"), "pending");
});

test("month helpers compute previous month and sequences across year boundaries", () => {
  assert.equal(getPreviousMonthKey(new Date("2026-01-15T10:00:00Z")), "2025-12");
  assert.equal(getPreviousMonthKey(new Date("2026-12-23T10:00:00Z")), "2026-11");
  assert.equal(normalizeMonthKey("2026-11"), "2026-11");
  assert.equal(normalizeMonthKey("2026-13"), null);
  assert.deepEqual(getMonthSequence("2026-02", 3), ["2025-12", "2026-01", "2026-02"]);
});

test("calculateRate and calculateROI handle zero denominators cleanly", () => {
  assert.equal(calculateRate(3, 10), 30);
  assert.equal(calculateRate(0, 0), 0);
  assert.equal(calculateROI(15000, 10000), 50);
  assert.equal(calculateROI(5000, 10000), -50);
  assert.equal(calculateROI(5000, 0), null);
});

test("getLeadAnalytics aggregates month-wise, source-wise, and campaign ROI data with tenant isolation", async () => {
  const originalQuery = pool.query;
  const queries = [];

  pool.query = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes("FROM leads l")) {
      return {
        rows: [
          {
            id: "l1",
            source: "Instagram Ads",
            source_category: "paid_marketing",
            status: "Converted",
            campaign_id: "c1",
            converted_member_id: "m1",
            month_key: "2026-11",
            attributed_revenue: "12000",
          },
          {
            id: "l2",
            source: "Instagram Ads",
            source_category: "paid_marketing",
            status: "New",
            campaign_id: "c1",
            converted_member_id: null,
            month_key: "2026-11",
            attributed_revenue: "0",
          },
          {
            id: "l3",
            source: "Member Referral",
            source_category: null,
            status: "Lost",
            campaign_id: null,
            converted_member_id: null,
            month_key: "2026-11",
            attributed_revenue: "0",
          },
          {
            id: "l4",
            source: "Website",
            source_category: "organic_external",
            status: "Converted",
            campaign_id: null,
            converted_member_id: "m2",
            month_key: "2026-10",
            attributed_revenue: "5000",
          },
        ],
      };
    }
    if (sql.includes("FROM marketing_campaigns mc")) {
      return {
        rows: [
          {
            id: "c1",
            gym_id: "gym-1",
            branch_id: null,
            branch_name: null,
            name: "Nov Insta Promo",
            channel: "Instagram Ads",
            campaign_month: "2026-11",
            expenditure: "6000",
          },
        ],
      };
    }
    return { rows: [] };
  };

  try {
    const req = {
      tenant: { gymId: "gym-1", isSystemAdmin: false },
      query: { month: "2026-11", months: "3" },
    };
    let statusCode = 200;
    let body = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      },
    };

    await getLeadAnalytics(req, res, (err) => { throw err; });

    assert.equal(statusCode, 200);
    assert.equal(body.success, true);
    assert.equal(body.data.selectedMonth.total, 3);
    assert.equal(body.data.selectedMonth.converted, 1);
    assert.equal(body.data.selectedMonth.pending, 1);
    assert.equal(body.data.selectedMonth.lost, 1);
    assert.equal(body.data.selectedMonth.conversionRate, 33.33);
    assert.equal(body.data.selectedMonth.expenditure, 6000);
    assert.equal(body.data.selectedMonth.revenue, 12000);
    assert.equal(body.data.selectedMonth.roi, 100);

    assert.equal(body.data.campaignPerformance.length, 1);
    assert.equal(body.data.campaignPerformance[0].costPerLead, 3000);
    assert.equal(body.data.campaignPerformance[0].costPerConversion, 6000);
    assert.equal(body.data.campaignPerformance[0].roi, 100);
    assert.ok(queries[0].params.includes("gym-1"));
  } finally {
    pool.query = originalQuery;
  }
});

test("createCampaign rejects invalid campaign_month", async () => {
  const req = {
    tenant: { gymId: "gym-1", isSystemAdmin: false },
    user: { id: "u1" },
    body: { name: "Test", campaign_month: "2026-13", expenditure: 1000 },
  };
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };

  await createCampaign(req, res, (err) => { throw err; });
  assert.equal(statusCode, 400);
  assert.equal(body.success, false);
});

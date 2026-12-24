const pool = require("../config/db");
const { resolveBranchAccess } = require("../middleware/tenantMiddleware");
const { validateMoney } = require("../utils/financeUtils");
const {
  SOURCE_CATEGORIES,
  classifyLeadSource,
  classifyLeadStatus,
  getPreviousMonthKey,
  normalizeMonthKey,
  formatMonthLabel,
  getMonthSequence,
  calculateRate,
  calculateROI,
} = require("../utils/leadAnalyticsUtils");

/**
 * Resolves tenant + branch SQL filter conditions for leads (alias `l`, branches `b`)
 * or campaigns (alias `mc`, branches `b`).
 */
const buildTenantFilter = (req, alias, branchJoinCol, { gymId, branchId }) => {
  const conditions = [];
  const params = [];

  if (req.tenant?.gymId) {
    params.push(req.tenant.gymId);
    conditions.push(`COALESCE(b.gym_id, ${alias === "mc" ? "mc.gym_id" : "NULL"}) = $${params.length}`);
  } else if (!req.tenant?.isSystemAdmin) {
    return { error: { status: 403, message: "You do not have permission to access lead analytics" } };
  }

  const branchAccess = resolveBranchAccess(req);
  if (branchAccess.type === "BRANCH" && branchAccess.branchId) {
    params.push(branchAccess.branchId);
    conditions.push(`${alias}.${branchJoinCol} = $${params.length}`);
  } else if (branchId && branchId !== "all") {
    params.push(branchId);
    conditions.push(`${alias}.${branchJoinCol} = $${params.length}`);
  } else if (gymId && gymId !== "all" && req.tenant?.isSystemAdmin) {
    params.push(gymId);
    conditions.push(`COALESCE(b.gym_id, ${alias === "mc" ? "mc.gym_id" : "NULL"}) = $${params.length}`);
  }

  return { conditions, params };
};

// ======================================================
// GET LEAD ANALYTICS & ROI REPORTS
// ======================================================
const getLeadAnalytics = async (req, res, next) => {
  try {
    const { gymId, branchId, month, months = "6", sourceCategory } = req.query;

    const now = new Date();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const previousMonthKey = getPreviousMonthKey(now);
    const selectedMonthKey = normalizeMonthKey(month) || previousMonthKey;
    const monthsCount = Math.max(1, Math.min(24, parseInt(months, 10) || 6));
    const trendEndMonthKey = selectedMonthKey > currentMonthKey ? selectedMonthKey : currentMonthKey;
    const monthSequence = getMonthSequence(trendEndMonthKey, monthsCount);

    const leadFilter = buildTenantFilter(req, "l", "branch_id", { gymId, branchId });
    if (leadFilter.error) {
      return res.status(leadFilter.error.status).json({ success: false, message: leadFilter.error.message });
    }

    const campaignFilter = buildTenantFilter(req, "mc", "branch_id", { gymId, branchId });
    if (campaignFilter.error) {
      return res.status(campaignFilter.error.status).json({ success: false, message: campaignFilter.error.message });
    }

    const leadWhere = leadFilter.conditions.length > 0 ? `WHERE ${leadFilter.conditions.join(" AND ")}` : "";
    const campaignWhere = campaignFilter.conditions.length > 0 ? `WHERE ${campaignFilter.conditions.join(" AND ")}` : "";

    const leadsQuery = `
      SELECT
        l.id,
        l.source,
        l.source_category,
        l.status,
        l.campaign_id,
        l.converted_member_id,
        l.created_at,
        TO_CHAR(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month_key,
        COALESCE(pay.total_paid, 0) AS attributed_revenue
      FROM leads l
      LEFT JOIN branches b ON l.branch_id = b.id
      LEFT JOIN (
        SELECT member_id, SUM(amount) AS total_paid
        FROM payments
        WHERE LOWER(status) IN ('completed', 'success', 'paid')
        GROUP BY member_id
      ) pay ON pay.member_id = l.converted_member_id
      ${leadWhere}
    `;

    const campaignsQuery = `
      SELECT
        mc.*,
        b.name AS branch_name
      FROM marketing_campaigns mc
      LEFT JOIN branches b ON mc.branch_id = b.id
      ${campaignWhere}
      ORDER BY mc.campaign_month DESC, mc.created_at DESC
    `;

    const [leadsRes, campaignsRes] = await Promise.all([
      pool.query(leadsQuery, leadFilter.params),
      pool.query(campaignsQuery, campaignFilter.params),
    ]);

    const rawLeads = leadsRes.rows;
    const campaigns = campaignsRes.rows;

    // Classify every lead once
    const classifiedLeads = rawLeads
      .map((lead) => {
        const category = classifyLeadSource(lead.source, lead.source_category);
        const bucket = classifyLeadStatus(lead.status);
        const revenue = bucket === "converted" ? Number(lead.attributed_revenue || 0) : 0;
        return {
          ...lead,
          category,
          bucket,
          revenue,
        };
      })
      .filter((lead) => {
        if (sourceCategory && SOURCE_CATEGORIES[sourceCategory]) {
          return lead.category === sourceCategory;
        }
        return true;
      });

    // Helper to summarize a list of leads + campaigns for a given monthKey
    const summarizeMonth = (mKey) => {
      const monthLeads = classifiedLeads.filter((l) => l.month_key === mKey);
      const monthCampaigns = campaigns.filter((c) => c.campaign_month === mKey);

      let converted = 0;
      let pending = 0;
      let lost = 0;
      let revenue = 0;
      let paidRevenue = 0;
      let internalLeads = 0;
      let paidLeads = 0;
      let organicLeads = 0;

      for (const l of monthLeads) {
        if (l.bucket === "converted") converted += 1;
        else if (l.bucket === "lost") lost += 1;
        else pending += 1;

        revenue += l.revenue;
        if (l.category === "internal_direct") internalLeads += 1;
        else if (l.category === "paid_marketing") {
          paidLeads += 1;
          paidRevenue += l.revenue;
        } else {
          organicLeads += 1;
        }
      }

      const total = monthLeads.length;
      const expenditure = monthCampaigns.reduce((sum, c) => sum + Number(c.expenditure || 0), 0);

      return {
        month: mKey,
        label: formatMonthLabel(mKey),
        total,
        converted,
        pending,
        lost,
        conversionRate: calculateRate(converted, total),
        internalLeads,
        paidLeads,
        organicLeads,
        expenditure: Number(expenditure.toFixed(2)),
        revenue: Number(revenue.toFixed(2)),
        paidRevenue: Number(paidRevenue.toFixed(2)),
        roi: calculateROI(paidRevenue, expenditure),
        overallRoi: calculateROI(revenue, expenditure),
      };
    };

    const currentMonth = summarizeMonth(currentMonthKey);
    const previousMonth = summarizeMonth(previousMonthKey);
    const selectedMonth = summarizeMonth(selectedMonthKey);
    const monthWise = monthSequence.map((mKey) => summarizeMonth(mKey));

    // Source-category breakdown for selectedMonth
    const selectedLeads = classifiedLeads.filter((l) => l.month_key === selectedMonthKey);
    const selectedTotal = selectedLeads.length;

    const sourceCategoryBreakdown = Object.values(SOURCE_CATEGORIES).map((cat) => {
      const catLeads = selectedLeads.filter((l) => l.category === cat.key);
      const converted = catLeads.filter((l) => l.bucket === "converted").length;
      const lost = catLeads.filter((l) => l.bucket === "lost").length;
      const pending = catLeads.length - converted - lost;
      const revenue = catLeads.reduce((s, l) => s + l.revenue, 0);

      return {
        category: cat.key,
        label: cat.label,
        shortLabel: cat.shortLabel,
        total: catLeads.length,
        converted,
        pending,
        lost,
        conversionRate: calculateRate(converted, catLeads.length),
        sharePercent: calculateRate(catLeads.length, selectedTotal),
        revenue: Number(revenue.toFixed(2)),
      };
    });

    // Individual source breakdown for selectedMonth
    const sourceMap = new Map();
    for (const l of selectedLeads) {
      const sourceName = (l.source && String(l.source).trim()) || "Unspecified";
      const key = `${l.category}::${sourceName}`;
      if (!sourceMap.has(key)) {
        sourceMap.set(key, {
          source: sourceName,
          category: l.category,
          categoryLabel: SOURCE_CATEGORIES[l.category]?.shortLabel || l.category,
          total: 0,
          converted: 0,
          pending: 0,
          lost: 0,
          revenue: 0,
        });
      }
      const entry = sourceMap.get(key);
      entry.total += 1;
      if (l.bucket === "converted") entry.converted += 1;
      else if (l.bucket === "lost") entry.lost += 1;
      else entry.pending += 1;
      entry.revenue += l.revenue;
    }

    const sourceBreakdown = Array.from(sourceMap.values())
      .map((entry) => ({
        ...entry,
        conversionRate: calculateRate(entry.converted, entry.total),
        revenue: Number(entry.revenue.toFixed(2)),
      }))
      .sort((a, b) => b.total - a.total || b.converted - a.converted);

    // Campaign performance & ROI
    const campaignPerformance = campaigns.map((c) => {
      const linkedLeads = classifiedLeads.filter((l) => l.campaign_id === c.id);
      const total = linkedLeads.length;
      const converted = linkedLeads.filter((l) => l.bucket === "converted").length;
      const lost = linkedLeads.filter((l) => l.bucket === "lost").length;
      const pending = total - converted - lost;
      const expenditure = Number(c.expenditure || 0);
      const revenue = linkedLeads.reduce((s, l) => s + l.revenue, 0);

      return {
        id: c.id,
        gym_id: c.gym_id,
        branch_id: c.branch_id,
        branch_name: c.branch_name || "All Branches",
        name: c.name,
        channel: c.channel,
        campaign_month: c.campaign_month,
        month_label: formatMonthLabel(c.campaign_month),
        expenditure: Number(expenditure.toFixed(2)),
        start_date: c.start_date,
        end_date: c.end_date,
        notes: c.notes,
        total,
        converted,
        pending,
        lost,
        conversionRate: calculateRate(converted, total),
        costPerLead: total > 0 ? Number((expenditure / total).toFixed(2)) : null,
        costPerConversion: converted > 0 ? Number((expenditure / converted).toFixed(2)) : null,
        revenue: Number(revenue.toFixed(2)),
        roi: calculateROI(revenue, expenditure),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        currentMonthKey,
        previousMonthKey,
        selectedMonthKey,
        currentMonth,
        previousMonth,
        selectedMonth,
        monthWise,
        sourceCategoryBreakdown,
        sourceBreakdown,
        campaignPerformance,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// CAMPAIGN CRUD (Paid Marketing Expenditure)
// ======================================================
const getCampaigns = async (req, res, next) => {
  try {
    const { gymId, branchId, month } = req.query;
    const filter = buildTenantFilter(req, "mc", "branch_id", { gymId, branchId });
    if (filter.error) {
      return res.status(filter.error.status).json({ success: false, message: filter.error.message });
    }

    const normalizedMonth = normalizeMonthKey(month);
    if (normalizedMonth) {
      filter.params.push(normalizedMonth);
      filter.conditions.push(`mc.campaign_month = $${filter.params.length}`);
    }

    const whereClause = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
    const result = await pool.query(
      `
      SELECT mc.*, b.name AS branch_name
      FROM marketing_campaigns mc
      LEFT JOIN branches b ON mc.branch_id = b.id
      ${whereClause}
      ORDER BY mc.campaign_month DESC, mc.created_at DESC
      `,
      filter.params
    );

    return res.status(200).json({
      success: true,
      data: { campaigns: result.rows },
    });
  } catch (error) {
    next(error);
  }
};

const createCampaign = async (req, res, next) => {
  try {
    const { branch_id, name, channel, campaign_month, expenditure, start_date, end_date, notes } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: "Campaign name is required" });
    }

    const normalizedMonth = normalizeMonthKey(campaign_month);
    if (!normalizedMonth) {
      return res.status(400).json({ success: false, message: "Valid campaign_month (YYYY-MM) is required" });
    }

    const moneyCheck = validateMoney(expenditure ?? 0, { allowZero: true });
    if (!moneyCheck.valid) {
      return res.status(400).json({ success: false, message: moneyCheck.message || "Invalid expenditure amount" });
    }

    let targetBranchId = branch_id || req.tenant?.branchId || null;
    let targetGymId = req.tenant?.gymId || null;

    if (targetBranchId) {
      const bRes = await pool.query(`SELECT id, gym_id FROM branches WHERE id = $1 LIMIT 1`, [targetBranchId]);
      if (bRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: "Branch not found" });
      }
      if (req.tenant?.gymId && bRes.rows[0].gym_id !== req.tenant.gymId) {
        return res.status(403).json({ success: false, message: "You do not have access to this branch" });
      }
      if (req.tenant?.branchId && req.tenant.branchId !== targetBranchId) {
        return res.status(403).json({ success: false, message: "You do not have access to this branch" });
      }
      targetGymId = bRes.rows[0].gym_id;
    }

    const result = await pool.query(
      `
      INSERT INTO marketing_campaigns (
        gym_id, branch_id, name, channel, campaign_month, expenditure, start_date, end_date, notes, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
      `,
      [
        targetGymId,
        targetBranchId,
        String(name).trim(),
        channel ? String(channel).trim() : "Paid Ads",
        normalizedMonth,
        moneyCheck.amount,
        start_date || null,
        end_date || null,
        notes || null,
        req.user?.id || null,
      ]
    );

    return res.status(201).json({
      success: true,
      data: { campaign: result.rows[0] },
    });
  } catch (error) {
    next(error);
  }
};

const updateCampaign = async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    const { branch_id, name, channel, campaign_month, expenditure, start_date, end_date, notes } = req.body;

    const existing = await pool.query(`SELECT * FROM marketing_campaigns WHERE id = $1 LIMIT 1`, [campaignId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Campaign not found" });
    }

    const camp = existing.rows[0];
    if (req.tenant?.gymId && camp.gym_id && camp.gym_id !== req.tenant.gymId) {
      return res.status(404).json({ success: false, message: "Campaign not found" });
    }
    if (req.tenant?.branchId && camp.branch_id && camp.branch_id !== req.tenant.branchId) {
      return res.status(403).json({ success: false, message: "You do not have access to this campaign" });
    }

    let normalizedMonth = undefined;
    if (campaign_month !== undefined) {
      normalizedMonth = normalizeMonthKey(campaign_month);
      if (!normalizedMonth) {
        return res.status(400).json({ success: false, message: "Valid campaign_month (YYYY-MM) is required" });
      }
    }

    let parsedExpenditure = undefined;
    if (expenditure !== undefined) {
      const moneyCheck = validateMoney(expenditure, { allowZero: true });
      if (!moneyCheck.valid) {
        return res.status(400).json({ success: false, message: moneyCheck.message || "Invalid expenditure amount" });
      }
      parsedExpenditure = moneyCheck.amount;
    }

    const result = await pool.query(
      `
      UPDATE marketing_campaigns
      SET branch_id = CASE WHEN $1::boolean THEN $2::uuid ELSE branch_id END,
          name = COALESCE($3, name),
          channel = COALESCE($4, channel),
          campaign_month = COALESCE($5, campaign_month),
          expenditure = COALESCE($6, expenditure),
          start_date = CASE WHEN $7::boolean THEN $8::date ELSE start_date END,
          end_date = CASE WHEN $9::boolean THEN $10::date ELSE end_date END,
          notes = COALESCE($11, notes),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $12
      RETURNING *
      `,
      [
        branch_id !== undefined,
        branch_id || null,
        name ? String(name).trim() : null,
        channel ? String(channel).trim() : null,
        normalizedMonth || null,
        parsedExpenditure !== undefined ? parsedExpenditure : null,
        start_date !== undefined,
        start_date || null,
        end_date !== undefined,
        end_date || null,
        notes !== undefined ? notes : null,
        campaignId,
      ]
    );

    return res.status(200).json({
      success: true,
      data: { campaign: result.rows[0] },
    });
  } catch (error) {
    next(error);
  }
};

const deleteCampaign = async (req, res, next) => {
  try {
    const { campaignId } = req.params;
    const existing = await pool.query(`SELECT * FROM marketing_campaigns WHERE id = $1 LIMIT 1`, [campaignId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Campaign not found" });
    }

    const camp = existing.rows[0];
    if (req.tenant?.gymId && camp.gym_id && camp.gym_id !== req.tenant.gymId) {
      return res.status(404).json({ success: false, message: "Campaign not found" });
    }
    if (req.tenant?.branchId && camp.branch_id && camp.branch_id !== req.tenant.branchId) {
      return res.status(403).json({ success: false, message: "You do not have access to this campaign" });
    }

    await pool.query(`DELETE FROM marketing_campaigns WHERE id = $1`, [campaignId]);
    return res.status(200).json({ success: true, message: "Campaign deleted successfully" });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getLeadAnalytics,
  getCampaigns,
  createCampaign,
  updateCampaign,
  deleteCampaign,
};

const pool = require("../config/db");
const { resolveBranchAccess } = require("../middleware/tenantMiddleware");
const notificationService = require("../services/notificationService");
const { sanitizePhone, isValidPhone } = require("../utils/phoneValidation");
const { buildCreatedAtWhereFragment } = require("../utils/dateUtils");
const { generateNextInvoiceNumber } = require("../utils/invoiceUtils");
const {
  expireOverdueMemberships,
  resumeExpiredFreezes,
} = require("../services/membershipExpiryService");

// ======================================================
// CREATE MEMBER
// ======================================================

const createMember = async (req, res, next) => {
  try {
    const {
      gymId: clientGymId,
      branchId: rawBranchId,
      referredBy,
      dateOfBirth,
      gender,
      country,
      state,
      city,
      address,
      pincode,
      profilePhotoUrl,
      emergencyContactName,
      emergencyContactPhone,
      fullName,
      email,
      phone,
      healthNotes,
      joinDate,
    } = req.body;

    if (!fullName || !fullName.trim() || !phone) {
      return res.status(400).json({
        success: false,
        message: "Full name and phone are required",
      });
    }

    if (dateOfBirth) {
      const dob = new Date(dateOfBirth);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (isNaN(dob.getTime()) || dob > today) {
        return res.status(400).json({
          success: false,
          message: "Date of birth cannot be in the future",
        });
      }
    }

    const cleanPhone = sanitizePhone(phone);
    if (!cleanPhone || cleanPhone.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "Phone number must be exactly 10 digits",
      });
    }
    if (!isValidPhone(cleanPhone)) {
      return res.status(400).json({
        success: false,
        message: "Phone number must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
      });
    }

    if (email && email.trim()) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email.trim())) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid email address",
        });
      }
    }

    let cleanEmerPhone = null;
    if (emergencyContactPhone && String(emergencyContactPhone).trim()) {
      cleanEmerPhone = sanitizePhone(emergencyContactPhone);
      if (cleanEmerPhone.length !== 10) {
        return res.status(400).json({
          success: false,
          message: "Emergency contact phone must be exactly 10 digits",
        });
      }
      if (!isValidPhone(cleanEmerPhone)) {
        return res.status(400).json({
          success: false,
          message: "Emergency contact phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
        });
      }
    }

    // Resolve branchId: use explicit branchId if provided, otherwise fall back to the gym's
    // first active branch or auto-create a default "Main Branch" for Starter/single-location gyms.
    let branchId = rawBranchId || req.tenant?.branchId || null;
    let branchResult;

    if (!branchId) {
      const effectiveGymId = req.tenant?.gymId || (req.tenant?.isSystemAdmin ? clientGymId : null);
      if (!effectiveGymId) {
        return res.status(400).json({
          success: false,
          message: "Branch or Gym is required",
        });
      }

      const existingBranchRes = await pool.query(
        `
        SELECT id, gym_id, is_active
        FROM branches
        WHERE gym_id = $1 AND is_active = true
        ORDER BY created_at ASC
        LIMIT 1
        `,
        [effectiveGymId]
      );

      if (existingBranchRes.rows.length > 0) {
        branchResult = existingBranchRes;
        branchId = existingBranchRes.rows[0].id;
      } else {
        const gymCheck = await pool.query(
          `SELECT id, email, phone, city, is_active FROM gyms WHERE id = $1 LIMIT 1`,
          [effectiveGymId]
        );
        if (gymCheck.rows.length === 0) {
          return res.status(404).json({
            success: false,
            message: "Gym not found",
          });
        }
        if (!gymCheck.rows[0].is_active) {
          return res.status(400).json({
            success: false,
            message: "Cannot create member in an inactive gym",
          });
        }

        const g = gymCheck.rows[0];
        branchResult = await pool.query(
          `
          INSERT INTO branches (gym_id, name, phone, email, city, is_active)
          VALUES ($1, 'Main Branch', $2, $3, $4, true)
          RETURNING id, gym_id, is_active
          `,
          [effectiveGymId, g.phone || null, g.email || null, g.city || null]
        );
        branchId = branchResult.rows[0].id;
      }
    } else {
      branchResult = await pool.query(
        `
        SELECT
          id,
          gym_id,
          is_active
        FROM branches
        WHERE id = $1
        LIMIT 1
        `,
        [branchId]
      );
    }

    if (branchResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    if (!branchResult.rows[0].is_active) {
      return res.status(400).json({
        success: false,
        message: "Cannot create member in an inactive branch",
      });
    }

    if (req.tenant?.gymId && branchResult.rows[0].gym_id !== req.tenant.gymId) {
      return res.status(403).json({
        success: false,
        message: "Branch does not belong to your gym",
      });
    }

    // Reject duplicate phone numbers inside the same gym
    const dupMember = await pool.query(
      `
      SELECT m.id
      FROM members m
      JOIN branches b ON b.id = m.branch_id
      WHERE b.gym_id = $1 AND m.phone = $2
      LIMIT 1
      `,
      [branchResult.rows[0].gym_id, cleanPhone]
    );

    if (dupMember.rows.length > 0) {
      return res.status(400).json({
        success: false,
        message: "A member with this phone number already exists in this gym",
      });
    }

    if (req.body.leadId) {
      const existingLead = await pool.query(
        "SELECT id, status, converted_member_id FROM leads WHERE id = $1",
        [req.body.leadId]
      );
      if (existingLead.rows.length > 0) {
        if (existingLead.rows[0].status === "Converted" || existingLead.rows[0].converted_member_id) {
          return res.status(400).json({
            success: false,
            message: "Lead has already been converted to a member",
          });
        }
      }
    }

    const result = await pool.query(
      `
      INSERT INTO members (
        branch_id,
        referred_by,
        date_of_birth,
        gender,
        country,
        state,
        city,
        address,
        pincode,
        profile_photo_url,
        emergency_contact_name,
        emergency_contact_phone,
        full_name,
        email,
        phone,
        health_notes,
        join_date,
        created_by
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
      )
      RETURNING
        id,
        branch_id,
        user_id,
        referred_by,
        date_of_birth,
        gender,
        country,
        state,
        city,
        address,
        pincode,
        profile_photo_url,
        emergency_contact_name,
        emergency_contact_phone,
        full_name,
        email,
        phone,
        health_notes,
        join_date,
        created_by,
        is_active,
        created_at,
        updated_at
      `,
      [
        branchId,
        referredBy ?? null,
        dateOfBirth ?? null,
        gender ?? null,
        country ? country.trim() : "India",
        state ? state.trim() : null,
        city ? city.trim() : null,
        address ?? null,
        pincode ? String(pincode).trim() : null,
        profilePhotoUrl ?? null,
        emergencyContactName ?? null,
        cleanEmerPhone ?? null,
        fullName.trim(),
        email?.trim().toLowerCase() || null,
        cleanPhone,
        healthNotes ?? null,
        joinDate ?? null,
        req.user?.id || null,
      ]
    );

    // Trigger Notification Service
    try {
      const gymId = branchResult.rows[0].gym_id;
      await notificationService.sendMemberWelcome({
        gymId,
        memberId: result.rows[0].id,
        email: result.rows[0].email,
        phone: result.rows[0].phone,
        name: result.rows[0].full_name
      });
    } catch (notifError) {
      console.error("Failed to enqueue welcome notification:", notifError);
      // We don't fail the member creation if notification enqueue fails
    }

    // Link and convert lead if leadId is passed
    if (req.body.leadId) {
      try {
        await pool.query(
          `UPDATE leads 
           SET status = 'Converted', converted_member_id = $1, updated_at = CURRENT_TIMESTAMP 
           WHERE id = $2 AND (status IS DISTINCT FROM 'Converted' AND converted_member_id IS NULL)`,
          [result.rows[0].id, req.body.leadId]
        );
        await pool.query(
          `INSERT INTO lead_interactions (lead_id, interaction_type, notes, done_by, interaction_date)
           VALUES ($1, 'system', $2, $3, CURRENT_TIMESTAMP)`,
          [req.body.leadId, `Lead converted to member (${result.rows[0].full_name}).`, req.user?.id || null]
        );
      } catch (leadLinkErr) {
        console.error("Failed to link converted lead in memberController:", leadLinkErr);
      }
    }

    return res.status(201).json({
      success: true,
      message: "Member created successfully",
      data: {
        member: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET ALL MEMBERS
// ======================================================

const getMembers = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || "";
    const status = req.query.status || "all";
    const joinDate = req.query.joinDate || "all";
    const branchId = req.query.branchId;
    const gymId = req.query.gymId;
    const offset = (page - 1) * limit;

    // Eagerly sync auto-expiry and resumes
    try {
      await resumeExpiredFreezes();
      await expireOverdueMemberships();
    } catch (autoErr) {
      console.error("Auto membership status sync failed:", autoErr);
    }

    let baseQuery = `FROM members m 
    LEFT JOIN branches b ON b.id = m.branch_id 
    LEFT JOIN gyms g ON g.id = b.gym_id
    LEFT JOIN users cb ON cb.id = m.created_by
    LEFT JOIN LATERAL (
      SELECT 
        mp.name as plan_name, 
        mm.end_date as expiry_date, 
        mm.plan_id,
        mm.id as membership_id,
        CASE 
          WHEN mm.status = 'on_hold' THEN 'on_hold'
          WHEN mm.end_date < CURRENT_DATE THEN 'expired'
          ELSE mm.status
        END as membership_status,
        mm.freeze_start,
        mm.freeze_end,
        mp.max_freeze_days,
        COALESCE(mp.freeze_fee, 0) as plan_freeze_fee
      FROM member_memberships mm
      JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.member_id = m.id
      ORDER BY 
        CASE 
          WHEN mm.status = 'on_hold' THEN 1
          WHEN mm.status = 'active' AND mm.end_date >= CURRENT_DATE THEN 2
          ELSE 3
        END ASC,
        mm.end_date DESC
      LIMIT 1
    ) active_plan ON true`;
    let countParams = [];
    let dataParams = [];

    let hasWhere = false;

    // Tenant Gym Isolation
    if (req.tenant?.gymId) {
      baseQuery += hasWhere ? ` AND b.gym_id = $${countParams.length + 1}` : ` WHERE b.gym_id = $${countParams.length + 1}`;
      hasWhere = true;
      countParams.push(req.tenant.gymId);
      dataParams.push(req.tenant.gymId);
    } else if (!req.tenant?.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view members",
      });
    }

    // Role-based branch scoping (if assigned to a specific branch)
    if (req.user.branch_id) {
      baseQuery += hasWhere ? ` AND m.branch_id = $${countParams.length + 1}` : ` WHERE m.branch_id = $${countParams.length + 1}`;
      hasWhere = true;
      countParams.push(req.user.branch_id);
      dataParams.push(req.user.branch_id);
    } else if (branchId) {
      baseQuery += hasWhere ? ` AND m.branch_id = $${countParams.length + 1}` : ` WHERE m.branch_id = $${countParams.length + 1}`;
      hasWhere = true;
      countParams.push(branchId);
      dataParams.push(branchId);
    }

    // System-admin optional explicit gym filter
    if (req.tenant?.isSystemAdmin && gymId) {
      baseQuery += hasWhere ? ` AND b.gym_id = $${countParams.length + 1}` : ` WHERE b.gym_id = $${countParams.length + 1}`;
      hasWhere = true;
      countParams.push(gymId);
      dataParams.push(gymId);
    }

    // Search Condition
    if (search) {
      const searchStr = `%${search}%`;
      const searchCondition = `(m.full_name ILIKE $${countParams.length + 1} OR m.email ILIKE $${countParams.length + 1} OR m.phone ILIKE $${countParams.length + 1})`;

      baseQuery += hasWhere ? ` AND ${searchCondition}` : ` WHERE ${searchCondition}`;
      hasWhere = true;

      countParams.push(searchStr);
      dataParams.push(searchStr);
    }

    // Status Filter
    if (status === 'active') {
      baseQuery += hasWhere ? ` AND m.is_active = true` : ` WHERE m.is_active = true`;
      hasWhere = true;
    } else if (status === 'inactive') {
      baseQuery += hasWhere ? ` AND m.is_active = false` : ` WHERE m.is_active = false`;
      hasWhere = true;
    } else if (status === 'expiring_soon' || status === 'expiring_7_days') {
      baseQuery += hasWhere
        ? ` AND active_plan.membership_status = 'active' AND active_plan.expiry_date >= CURRENT_DATE AND active_plan.expiry_date <= CURRENT_DATE + INTERVAL '7 days'`
        : ` WHERE active_plan.membership_status = 'active' AND active_plan.expiry_date >= CURRENT_DATE AND active_plan.expiry_date <= CURRENT_DATE + INTERVAL '7 days'`;
      hasWhere = true;
    } else if (status === 'expired') {
      baseQuery += hasWhere
        ? ` AND (active_plan.membership_status = 'expired' OR (active_plan.expiry_date IS NOT NULL AND active_plan.expiry_date < CURRENT_DATE))`
        : ` WHERE (active_plan.membership_status = 'expired' OR (active_plan.expiry_date IS NOT NULL AND active_plan.expiry_date < CURRENT_DATE))`;
      hasWhere = true;
    } else if (status === 'on_hold') {
      baseQuery += hasWhere
        ? ` AND active_plan.membership_status = 'on_hold'`
        : ` WHERE active_plan.membership_status = 'on_hold'`;
      hasWhere = true;
    }

    // Join Date Filter
    if (joinDate === 'last30') {
      baseQuery += hasWhere ? ` AND m.join_date >= NOW() - INTERVAL '30 days'` : ` WHERE m.join_date >= NOW() - INTERVAL '30 days'`;
      hasWhere = true;
    } else if (joinDate === 'thisYear') {
      baseQuery += hasWhere ? ` AND EXTRACT(YEAR FROM m.join_date) = EXTRACT(YEAR FROM NOW())` : ` WHERE EXTRACT(YEAR FROM m.join_date) = EXTRACT(YEAR FROM NOW())`;
      hasWhere = true;
    }

    // Created At Date / Range Filter
    const createdClause = buildCreatedAtWhereFragment("m.created_at", req.query, [countParams, dataParams], hasWhere);
    if (createdClause) {
      baseQuery += createdClause;
      hasWhere = true;
    }

    const ALLOWED_SORT_FIELDS = {
      full_name: "m.full_name",
      plan_name: "active_plan.plan_name",
      expiry_date: "active_plan.expiry_date",
      is_active: "m.is_active",
      created_at: "m.created_at",
    };
    const sortField = ALLOWED_SORT_FIELDS[req.query.sort_by] || "m.created_at";
    const sortDir = req.query.sort_dir === "asc" ? "ASC" : "DESC";

    // Total & Stats Query
    const statsQuery = `
      SELECT
        COUNT(*)::int AS total_items,
        COUNT(CASE WHEN m.is_active = true THEN 1 END)::int AS active_items,
        COUNT(CASE WHEN active_plan.plan_name IS NOT NULL THEN 1 END)::int AS on_plan_items,
        COUNT(CASE WHEN active_plan.expiry_date IS NOT NULL AND active_plan.membership_status <> 'on_hold' AND active_plan.expiry_date >= CURRENT_DATE AND active_plan.expiry_date <= CURRENT_DATE + INTERVAL '7 days' THEN 1 END)::int AS expiring_7_days_items
      ${baseQuery}
    `;
    const statsResult = await pool.query(statsQuery, countParams);
    const totalItems = parseInt(statsResult.rows[0]?.total_items, 10) || 0;
    const activeMembers = parseInt(statsResult.rows[0]?.active_items, 10) || 0;
    const membersOnPlan = parseInt(statsResult.rows[0]?.on_plan_items, 10) || 0;
    const expiringIn7Days = parseInt(statsResult.rows[0]?.expiring_7_days_items, 10) || 0;
    const totalPages = Math.ceil(totalItems / limit);

    // Data Query
    dataParams.push(limit, offset);
    const limitOffsetCondition = ` LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`;

    const dataQuery = `
      SELECT
        m.id,
        m.branch_id,
        b.name AS branch_name,
        b.gym_id,
        g.name AS gym_name,
        m.user_id,
        m.referred_by,
        m.date_of_birth,
        m.gender,
        m.country,
        m.state,
        m.city,
        m.address,
        m.pincode,
        m.profile_photo_url,
        m.emergency_contact_name,
        m.emergency_contact_phone,
        m.full_name,
        m.email,
        m.phone,
        m.health_notes,
        m.join_date,
        m.is_active,
        m.created_by,
        cb.full_name AS created_by_name,
        m.created_at,
        m.updated_at,
        active_plan.plan_name,
        active_plan.expiry_date,
        active_plan.plan_id,
        active_plan.membership_id,
        active_plan.membership_status,
        active_plan.freeze_start,
        active_plan.freeze_end,
        active_plan.max_freeze_days,
        active_plan.plan_freeze_fee
      ${baseQuery}
      ORDER BY ${sortField} ${sortDir}
      ${limitOffsetCondition}
    `;

    const result = await pool.query(dataQuery, dataParams);

    return res.status(200).json({
      success: true,
      data: {
        members: result.rows,
        stats: {
          totalMembers: totalItems,
          activeMembers,
          membersOnPlan,
          expiringIn7Days,
        },
        pagination: {
          totalItems,
          totalPages,
          currentPage: page,
          limit,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// EXPORT MEMBERS (AJAX/CSV)
// ======================================================

const exportMembers = async (req, res, next) => {
  try {
    const search = req.query.search || "";
    const status = req.query.status || "all";
    const joinDate = req.query.joinDate || "all";
    const branchId = req.query.branchId;
    const gymId = req.query.gymId;
    const idsParam = req.query.ids;
    const selectedIds = typeof idsParam === "string"
      ? idsParam.split(",").map((id) => id.trim()).filter(Boolean)
      : [];

    let baseQuery = `FROM members m 
    LEFT JOIN branches b ON b.id = m.branch_id 
    LEFT JOIN gyms g ON g.id = b.gym_id
    LEFT JOIN users cb ON cb.id = m.created_by
    LEFT JOIN LATERAL (
      SELECT 
        mp.name as plan_name, 
        mm.end_date as expiry_date, 
        mm.plan_id,
        CASE 
          WHEN mm.status = 'on_hold' THEN 'on_hold'
          WHEN mm.end_date < CURRENT_DATE THEN 'expired'
          ELSE mm.status
        END as membership_status
      FROM member_memberships mm
      JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.member_id = m.id
      ORDER BY 
        CASE 
          WHEN mm.status = 'on_hold' THEN 1
          WHEN mm.status = 'active' AND mm.end_date >= CURRENT_DATE THEN 2
          ELSE 3
        END ASC,
        mm.end_date DESC
      LIMIT 1
    ) active_plan ON true`;
    let dataParams = [];
    let hasWhere = false;

    // Tenant Gym Isolation
    if (req.tenant?.gymId) {
      baseQuery += hasWhere ? ` AND b.gym_id = $${dataParams.length + 1}` : ` WHERE b.gym_id = $${dataParams.length + 1}`;
      hasWhere = true;
      dataParams.push(req.tenant.gymId);
    } else if (!req.tenant?.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to export members",
      });
    }

    // Role-based branch scoping (if assigned to a specific branch)
    if (req.user.branch_id) {
      baseQuery += hasWhere ? ` AND m.branch_id = $${dataParams.length + 1}` : ` WHERE m.branch_id = $${dataParams.length + 1}`;
      hasWhere = true;
      dataParams.push(req.user.branch_id);
    } else if (branchId) {
      baseQuery += hasWhere ? ` AND m.branch_id = $${dataParams.length + 1}` : ` WHERE m.branch_id = $${dataParams.length + 1}`;
      hasWhere = true;
      dataParams.push(branchId);
    }

    // System-admin optional explicit gym filter
    if (req.tenant?.isSystemAdmin && gymId) {
      baseQuery += hasWhere ? ` AND b.gym_id = $${dataParams.length + 1}` : ` WHERE b.gym_id = $${dataParams.length + 1}`;
      hasWhere = true;
      dataParams.push(gymId);
    }

    // Search Condition
    if (search) {
      const searchStr = `%${search}%`;
      const searchCondition = `(m.full_name ILIKE $${dataParams.length + 1} OR m.email ILIKE $${dataParams.length + 1} OR m.phone ILIKE $${dataParams.length + 1})`;
      baseQuery += hasWhere ? ` AND ${searchCondition}` : ` WHERE ${searchCondition}`;
      dataParams.push(searchStr);
      hasWhere = true;
    }

    // Status Filter
    if (status === 'active') {
      baseQuery += hasWhere ? ` AND m.is_active = true` : ` WHERE m.is_active = true`;
      hasWhere = true;
    } else if (status === 'inactive') {
      baseQuery += hasWhere ? ` AND m.is_active = false` : ` WHERE m.is_active = false`;
      hasWhere = true;
    } else if (status === 'expiring_soon' || status === 'expiring_7_days') {
      baseQuery += hasWhere
        ? ` AND active_plan.membership_status = 'active' AND active_plan.expiry_date >= CURRENT_DATE AND active_plan.expiry_date <= CURRENT_DATE + INTERVAL '7 days'`
        : ` WHERE active_plan.membership_status = 'active' AND active_plan.expiry_date >= CURRENT_DATE AND active_plan.expiry_date <= CURRENT_DATE + INTERVAL '7 days'`;
      hasWhere = true;
    } else if (status === 'expired') {
      baseQuery += hasWhere
        ? ` AND (active_plan.membership_status = 'expired' OR (active_plan.expiry_date IS NOT NULL AND active_plan.expiry_date < CURRENT_DATE))`
        : ` WHERE (active_plan.membership_status = 'expired' OR (active_plan.expiry_date IS NOT NULL AND active_plan.expiry_date < CURRENT_DATE))`;
      hasWhere = true;
    } else if (status === 'on_hold') {
      baseQuery += hasWhere
        ? ` AND active_plan.membership_status = 'on_hold'`
        : ` WHERE active_plan.membership_status = 'on_hold'`;
      hasWhere = true;
    }

    // Join Date Filter
    if (joinDate === 'last30') {
      baseQuery += hasWhere ? ` AND m.join_date >= NOW() - INTERVAL '30 days'` : ` WHERE m.join_date >= NOW() - INTERVAL '30 days'`;
      hasWhere = true;
    } else if (joinDate === 'thisYear') {
      baseQuery += hasWhere ? ` AND EXTRACT(YEAR FROM m.join_date) = EXTRACT(YEAR FROM NOW())` : ` WHERE EXTRACT(YEAR FROM m.join_date) = EXTRACT(YEAR FROM NOW())`;
      hasWhere = true;
    }

    // Optional selected member IDs filter
    if (selectedIds.length > 0) {
      baseQuery += hasWhere ? ` AND m.id::text = ANY($${dataParams.length + 1}::text[])` : ` WHERE m.id::text = ANY($${dataParams.length + 1}::text[])`;
      hasWhere = true;
      dataParams.push(selectedIds);
    }

    const dataQuery = `
      SELECT
        m.id,
        m.branch_id,
        b.name AS branch_name,
        g.name AS gym_name,
        m.full_name,
        m.email,
        m.phone,
        m.join_date,
        m.is_active,
        active_plan.plan_name,
        active_plan.expiry_date,
        active_plan.membership_status
      ${baseQuery}
      ORDER BY m.created_at DESC
    `;

    const result = await pool.query(dataQuery, dataParams);
    const members = result.rows;

    const headers = ["Sno", "Name", "Email", "Phone", "Plan", "Expiry", "Gym", "Branch", "Status"];
    const csvRows = [headers.join(",")];

    members.forEach((m, index) => {
      const planLabel = m.membership_status === 'on_hold'
        ? `${m.plan_name || 'Plan'} (On Hold)`
        : (m.plan_name || 'No plan');

      const statusLabel = m.membership_status === 'on_hold'
        ? "On Hold"
        : (m.is_active ? "Active" : "Inactive");

      const row = [
        index + 1,
        `"${m.full_name || ''}"`,
        `"${m.email || ''}"`,
        `"${m.phone || ''}"`,
        `"${planLabel}"`,
        `"${m.expiry_date ? new Date(m.expiry_date).toLocaleDateString() : ''}"`,
        `"${m.gym_name || ''}"`,
        `"${m.branch_name || ''}"`,
        statusLabel
      ];
      csvRows.push(row.join(","));
    });

    const csvContent = csvRows.join("\n");

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename=Members_Export_${new Date().toISOString().split('T')[0]}.csv`);
    return res.send(csvContent);

  } catch (error) {
    next(error);
  }
};

// ======================================================
// IMPORT MEMBERS (BATCH CSV)
// ======================================================

const parseDateSafe = (val) => {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

  const parts = str.split(/[\/\-\.]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      const year = parts[0];
      const month = String(parts[1]).padStart(2, "0");
      const day = String(parts[2]).padStart(2, "0");
      return `${year}-${month}-${day}`;
    }
    if (parts[2].length === 4) {
      const year = parts[2];
      const p0 = parseInt(parts[0], 10);
      const p1 = parseInt(parts[1], 10);
      if (p0 > 12 && p1 <= 12) {
        return `${year}-${String(p1).padStart(2, "0")}-${String(p0).padStart(2, "0")}`;
      } else if (p1 > 12 && p0 <= 12) {
        return `${year}-${String(p0).padStart(2, "0")}-${String(p1).padStart(2, "0")}`;
      }
    }
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const d = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  return null;
};

const ALLOWED_GENDERS = new Map([
  ["male", "Male"],
  ["female", "Female"],
  ["other", "Other"],
]);

/**
 * Validate and normalize a single imported member row against the member schema.
 * Returns `{ value }` on success or `{ error, name, phone }` on validation failure.
 */
const validateImportMemberRow = (row) => {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { error: "Invalid row format: expected a member object", name: "Unknown", phone: "" };
  }

  const rawFullName = row.fullName !== undefined ? row.fullName : row.name;
  if (rawFullName !== undefined && rawFullName !== null && typeof rawFullName !== "string") {
    return { error: "Full name must be a text string", name: "Unknown", phone: "" };
  }
  const fullName = (rawFullName || "").trim();

  const rawPhone = row.phone !== undefined ? row.phone : row.contact;
  if (
    rawPhone !== undefined &&
    rawPhone !== null &&
    typeof rawPhone !== "string" &&
    typeof rawPhone !== "number"
  ) {
    return { error: "Phone must be a string or number", name: fullName || "Unknown", phone: "" };
  }
  const rawPhoneStr = rawPhone !== undefined && rawPhone !== null ? String(rawPhone) : "";
  const cleanPhone = sanitizePhone(rawPhoneStr);

  if (!fullName) {
    return { error: "Full name is required", name: "Unknown", phone: rawPhoneStr };
  }

  if (!cleanPhone || cleanPhone.length !== 10) {
    return { error: "Phone number must be exactly 10 digits", name: fullName, phone: rawPhoneStr };
  }
  if (!isValidPhone(cleanPhone)) {
    return {
      error: "Phone number must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
      name: fullName,
      phone: rawPhoneStr,
    };
  }

  // Email (optional)
  if (row.email !== undefined && row.email !== null && typeof row.email !== "string") {
    return { error: "Email must be a text string", name: fullName, phone: cleanPhone };
  }
  const email = (row.email || "").trim().toLowerCase() || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { error: `Invalid email address: ${email}`, name: fullName, phone: cleanPhone };
  }

  // Gender (optional: Male, Female, Other)
  if (row.gender !== undefined && row.gender !== null && typeof row.gender !== "string") {
    return { error: "Gender must be a text string", name: fullName, phone: cleanPhone };
  }
  const rawGender = (row.gender || "").trim();
  let gender = null;
  if (rawGender) {
    gender = ALLOWED_GENDERS.get(rawGender.toLowerCase()) || null;
    if (!gender) {
      return {
        error: `Invalid gender "${rawGender}": must be Male, Female, or Other`,
        name: fullName,
        phone: cleanPhone,
      };
    }
  }

  // Date of Birth (optional, valid date, not in the future)
  const rawDob = row.dateOfBirth !== undefined ? row.dateOfBirth : row.dob;
  if (rawDob !== undefined && rawDob !== null && typeof rawDob !== "string") {
    return { error: "Date of birth must be a date string (YYYY-MM-DD)", name: fullName, phone: cleanPhone };
  }
  const rawDobStr = (rawDob || "").trim();
  let dateOfBirth = null;
  if (rawDobStr) {
    dateOfBirth = parseDateSafe(rawDobStr);
    if (!dateOfBirth) {
      return {
        error: `Invalid date of birth format "${rawDobStr}" (expected YYYY-MM-DD)`,
        name: fullName,
        phone: cleanPhone,
      };
    }
    const dob = new Date(dateOfBirth);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (isNaN(dob.getTime()) || dob > today) {
      return { error: "Date of birth cannot be in the future", name: fullName, phone: cleanPhone };
    }
  }

  // Join Date (optional, valid date, defaults to today)
  if (row.joinDate !== undefined && row.joinDate !== null && typeof row.joinDate !== "string") {
    return { error: "Join date must be a date string (YYYY-MM-DD)", name: fullName, phone: cleanPhone };
  }
  const rawJoinStr = (row.joinDate || "").trim();
  let joinDate = new Date().toISOString().split("T")[0];
  if (rawJoinStr) {
    const parsedJoin = parseDateSafe(rawJoinStr);
    if (!parsedJoin || isNaN(new Date(parsedJoin).getTime())) {
      return {
        error: `Invalid join date format "${rawJoinStr}" (expected YYYY-MM-DD)`,
        name: fullName,
        phone: cleanPhone,
      };
    }
    joinDate = parsedJoin;
  }

  // Optional text fields: country, state, city, address, emergencyContactName, healthNotes
  const textFields = [
    ["country", row.country],
    ["state", row.state],
    ["city", row.city],
    ["address", row.address],
    ["emergencyContactName", row.emergencyContactName],
    ["healthNotes", row.healthNotes],
  ];
  for (const [fieldName, fieldVal] of textFields) {
    if (fieldVal !== undefined && fieldVal !== null && typeof fieldVal !== "string") {
      return { error: `${fieldName} must be a text string`, name: fullName, phone: cleanPhone };
    }
  }
  const country = (row.country || "").trim() || null;
  const state = (row.state || "").trim() || null;
  const city = (row.city || "").trim() || null;
  const address = (row.address || "").trim() || null;
  const emergencyContactName = (row.emergencyContactName || "").trim() || null;
  const healthNotes = (row.healthNotes || "").trim() || null;

  // Pincode (optional, 6-digit numeric)
  if (
    row.pincode !== undefined &&
    row.pincode !== null &&
    typeof row.pincode !== "string" &&
    typeof row.pincode !== "number"
  ) {
    return { error: "Pincode must be a 6-digit number", name: fullName, phone: cleanPhone };
  }
  const rawPincode = row.pincode !== undefined && row.pincode !== null ? String(row.pincode).trim() : "";
  let pincode = null;
  if (rawPincode) {
    if (!/^\d{6}$/.test(rawPincode)) {
      return {
        error: `Invalid pincode "${rawPincode}": must be a 6-digit number`,
        name: fullName,
        phone: cleanPhone,
      };
    }
    pincode = rawPincode;
  }

  // Profile Photo URL (optional)
  if (row.profilePhotoUrl !== undefined && row.profilePhotoUrl !== null && typeof row.profilePhotoUrl !== "string") {
    return { error: "Profile photo URL must be a text string", name: fullName, phone: cleanPhone };
  }
  const rawPhotoUrl = (row.profilePhotoUrl || "").trim();
  let profilePhotoUrl = null;
  if (rawPhotoUrl) {
    if (!/^(https?:\/\/.+|\/.+)/i.test(rawPhotoUrl)) {
      return {
        error: "Profile photo URL must be a valid http(s) URL or relative path",
        name: fullName,
        phone: cleanPhone,
      };
    }
    profilePhotoUrl = rawPhotoUrl;
  }

  // Emergency Contact Phone (optional, 10-digit mobile)
  if (
    row.emergencyContactPhone !== undefined &&
    row.emergencyContactPhone !== null &&
    typeof row.emergencyContactPhone !== "string" &&
    typeof row.emergencyContactPhone !== "number"
  ) {
    return { error: "Emergency contact phone must be a string or number", name: fullName, phone: cleanPhone };
  }
  const rawEmerPhone =
    row.emergencyContactPhone !== undefined && row.emergencyContactPhone !== null
      ? String(row.emergencyContactPhone).trim()
      : "";
  let emergencyContactPhone = null;
  if (rawEmerPhone) {
    emergencyContactPhone = sanitizePhone(rawEmerPhone);
    if (!emergencyContactPhone || emergencyContactPhone.length !== 10) {
      return {
        error: "Emergency contact phone must be exactly 10 digits",
        name: fullName,
        phone: cleanPhone,
      };
    }
    if (!isValidPhone(emergencyContactPhone)) {
      return {
        error: "Emergency contact phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
        name: fullName,
        phone: cleanPhone,
      };
    }
  }

  // Status (optional: Active / Inactive)
  let isActive = true;
  if (row.status !== undefined && row.status !== null && String(row.status).trim() !== "") {
    const statusNorm = String(row.status).trim().toLowerCase();
    if (statusNorm !== "active" && statusNorm !== "inactive") {
      return {
        error: `Invalid status "${row.status}": must be Active or Inactive`,
        name: fullName,
        phone: cleanPhone,
      };
    }
    isActive = statusNorm === "active";
  }

  return {
    value: {
      fullName,
      cleanPhone,
      email,
      gender,
      dateOfBirth,
      country,
      state,
      city,
      address,
      pincode,
      profilePhotoUrl,
      emergencyContactName,
      emergencyContactPhone,
      healthNotes,
      joinDate,
      isActive,
      branchName: typeof row.branchName === "string" ? row.branchName : "",
    },
  };
};

const importMembers = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { branchId, members } = req.body;

    if (!Array.isArray(members) || members.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No members provided for import",
      });
    }

    // Role-based branch access validation using shared helper (Day 2 Prompt 2)
    const branchAccess = resolveBranchAccess(req);
    let branchQuery = `SELECT b.id, b.name, b.gym_id, b.is_active FROM branches b`;
    let branchParams = [];

    if (branchAccess.type === "BRANCH" && branchAccess.branchId) {
      branchQuery += ` WHERE b.id = $1`;
      branchParams.push(branchAccess.branchId);
      if (branchAccess.gymId) {
        branchQuery += ` AND b.gym_id = $2`;
        branchParams.push(branchAccess.gymId);
      }
    } else if (branchAccess.gymId) {
      branchQuery += ` WHERE b.gym_id = $1`;
      branchParams.push(branchAccess.gymId);
    } else if (!req.tenant?.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to import members",
      });
    }

    const branchesRes = await client.query(branchQuery, branchParams);
    const accessibleBranches = branchesRes.rows;

    const branchMapById = new Map();
    const branchMapByName = new Map();
    for (const b of accessibleBranches) {
      branchMapById.set(b.id, b);
      branchMapByName.set(b.name.trim().toLowerCase(), b);
    }

    // Default branch selection
    let defaultBranch = null;
    if (branchId) {
      defaultBranch = branchMapById.get(branchId);
      if (!defaultBranch && req.user.role_name === "system-admin") {
        const bRes = await client.query("SELECT id, name, gym_id, is_active FROM branches WHERE id = $1", [branchId]);
        if (bRes.rows.length > 0) {
          defaultBranch = bRes.rows[0];
          branchMapById.set(defaultBranch.id, defaultBranch);
          branchMapByName.set(defaultBranch.name.trim().toLowerCase(), defaultBranch);
        }
      }
    } else if (req.user.branch_id && branchMapById.has(req.user.branch_id)) {
      defaultBranch = branchMapById.get(req.user.branch_id);
    } else if (accessibleBranches.length === 1) {
      defaultBranch = accessibleBranches[0];
    }

    const imported = [];
    const skipped = [];
    const seenPhonesInBatch = new Set();

    await client.query("BEGIN");

    for (let i = 0; i < members.length; i++) {
      const row = members[i];
      const rowNum = row?.rowNumber || (i + 1);
      const validated = validateImportMemberRow(row);
      if (validated.error) {
        skipped.push({
          row: rowNum,
          name: validated.name,
          phone: validated.phone,
          reason: validated.error,
        });
        continue;
      }

      const {
        fullName,
        cleanPhone,
        email,
        gender,
        dateOfBirth,
        country,
        state,
        city,
        address,
        pincode,
        profilePhotoUrl,
        emergencyContactName,
        emergencyContactPhone,
        healthNotes,
        joinDate,
        isActive,
        branchName,
      } = validated.value;

      // Determine target branch
      let targetBranch = defaultBranch;
      if (branchName) {
        const matched = branchMapByName.get(branchName.trim().toLowerCase());
        if (matched) {
          targetBranch = matched;
        }
      }

      if (!targetBranch) {
        skipped.push({
          row: rowNum,
          name: fullName,
          phone: cleanPhone,
          reason: "Target branch could not be determined. Please select a branch or provide a valid branch name.",
        });
        continue;
      }

      if (!targetBranch.is_active) {
        skipped.push({
          row: rowNum,
          name: fullName,
          phone: cleanPhone,
          reason: `Branch "${targetBranch.name}" is inactive`,
        });
        continue;
      }

      // Check duplicates within the file batch for this gym
      const batchKey = `${targetBranch.gym_id}_${cleanPhone}`;
      if (seenPhonesInBatch.has(batchKey)) {
        skipped.push({
          row: rowNum,
          name: fullName,
          phone: cleanPhone,
          reason: `Duplicate phone number within this import file for this gym`,
        });
        continue;
      }
      seenPhonesInBatch.add(batchKey);

      // Check duplicate in database for this gym
      const existingMember = await client.query(
        `SELECT m.id, m.full_name, b.name AS branch_name
         FROM members m
         JOIN branches b ON b.id = m.branch_id
         WHERE b.gym_id = $1 AND m.phone = $2
         LIMIT 1`,
        [targetBranch.gym_id, cleanPhone]
      );

      if (existingMember.rows.length > 0) {
        skipped.push({
          row: rowNum,
          name: fullName,
          phone: cleanPhone,
          reason: `A member with phone ${cleanPhone} already exists in this gym (${existingMember.rows[0].branch_name}: ${existingMember.rows[0].full_name})`,
        });
        continue;
      }

      // Insert member
      const insertResult = await client.query(
        `
        INSERT INTO members (
          branch_id,
          full_name,
          email,
          phone,
          gender,
          date_of_birth,
          country,
          state,
          city,
          address,
          pincode,
          profile_photo_url,
          emergency_contact_name,
          emergency_contact_phone,
          health_notes,
          join_date,
          is_active
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17
        )
        RETURNING id, full_name, phone, email, branch_id
        `,
        [
          targetBranch.id,
          fullName,
          email,
          cleanPhone,
          gender,
          dateOfBirth,
          country,
          state,
          city,
          address,
          pincode,
          profilePhotoUrl,
          emergencyContactName,
          emergencyContactPhone,
          healthNotes,
          joinDate,
          isActive,
        ]
      );

      imported.push({
        id: insertResult.rows[0].id,
        name: insertResult.rows[0].full_name,
        phone: insertResult.rows[0].phone,
        branch: targetBranch.name,
      });
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: `Import completed: ${imported.length} imported successfully, ${skipped.length} skipped.`,
      data: {
        total: members.length,
        importedCount: imported.length,
        skippedCount: skipped.length,
        imported,
        skipped,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
};

// ======================================================
// GET MEMBER BY ID
// ======================================================

const getMemberById = async (req, res, next) => {
  try {
    const { id } = req.params;

    let tenantFilter = "";
    const params = [id];
    if (req.tenant?.gymId) {
      tenantFilter = ` AND b.gym_id = $2`;
      params.push(req.tenant.gymId);
    }

    const result = await pool.query(
      `
      SELECT
        m.id,
        m.branch_id,
        b.name AS branch_name,
        b.gym_id,
        g.name AS gym_name,
        m.user_id,
        m.referred_by,
        m.date_of_birth,
        m.gender,
        m.country,
        m.state,
        m.city,
        m.address,
        m.pincode,
        m.profile_photo_url,
        m.emergency_contact_name,
        m.emergency_contact_phone,
        m.full_name,
        m.email,
        m.phone,
        m.health_notes,
        m.join_date,
        m.is_active,
        m.created_by,
        cb.full_name AS created_by_name,
        m.created_at,
        m.updated_at,
        active_plan.plan_name,
        active_plan.expiry_date,
        active_plan.plan_id,
        active_plan.membership_id,
        active_plan.membership_status,
        active_plan.freeze_start,
        active_plan.freeze_end,
        active_plan.max_freeze_days
      FROM members m
      LEFT JOIN branches b
        ON b.id = m.branch_id
      LEFT JOIN gyms g
        ON g.id = b.gym_id
      LEFT JOIN users cb
        ON cb.id = m.created_by
      LEFT JOIN LATERAL (
        SELECT 
          mp.name as plan_name, 
          mm.end_date as expiry_date, 
          mm.plan_id,
          mm.id as membership_id,
          CASE 
            WHEN mm.status = 'on_hold' THEN 'on_hold'
            WHEN mm.end_date < CURRENT_DATE THEN 'expired'
            ELSE mm.status
          END as membership_status,
          mm.freeze_start,
          mm.freeze_end,
          mp.max_freeze_days,
          COALESCE(mp.freeze_fee, 0) as plan_freeze_fee
        FROM member_memberships mm
        JOIN membership_plans mp ON mp.id = mm.plan_id
        WHERE mm.member_id = m.id
        ORDER BY 
          CASE 
            WHEN mm.status = 'on_hold' THEN 1
            WHEN mm.status = 'active' AND mm.end_date >= CURRENT_DATE THEN 2
            ELSE 3
          END ASC,
          mm.end_date DESC
        LIMIT 1
      ) active_plan ON true
      WHERE m.id = $1 ${tenantFilter}
      LIMIT 1
      `,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    // Fetch payment history for this member
    const paymentsResult = await pool.query(
      `
      SELECT 
        p.id,
        p.amount,
        p.payment_mode,
        p.payment_ref,
        p.payment_date,
        p.status,
        p.notes,
        p.created_at,
        mp.name AS plan_name,
        mm.start_date,
        mm.end_date
      FROM payments p
      LEFT JOIN member_memberships mm ON p.membership_id = mm.id
      LEFT JOIN membership_plans mp ON mm.plan_id = mp.id
      WHERE p.member_id = $1
      ORDER BY p.payment_date DESC, p.created_at DESC
      `,
      [id]
    );

    // Fetch full membership renewal history for this member
    const membershipsResult = await pool.query(
      `
      SELECT 
        mm.id,
        mm.plan_id,
        mm.start_date,
        mm.end_date,
        CASE 
          WHEN mm.status = 'on_hold' THEN 'on_hold'
          WHEN mm.end_date < CURRENT_DATE THEN 'expired'
          ELSE mm.status
        END AS status,
        mm.freeze_start,
        mm.freeze_end,
        mm.created_at,
        mp.name AS plan_name,
        mp.duration_days,
        mp.price AS plan_price
      FROM member_memberships mm
      LEFT JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.member_id = $1
      ORDER BY mm.end_date DESC, mm.start_date DESC
      `,
      [id]
    );

    return res.status(200).json({
      success: true,
      data: {
        member: {
          ...result.rows[0],
          payments: paymentsResult.rows,
          memberships: membershipsResult.rows,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPDATE MEMBER
// ======================================================

const updateMember = async (req, res, next) => {
  try {
    const { id } = req.params;

    const {
      branchId,
      referredBy,
      dateOfBirth,
      gender,
      country,
      state,
      city,
      address,
      pincode,
      profilePhotoUrl,
      emergencyContactName,
      emergencyContactPhone,
      fullName,
      email,
      phone,
      healthNotes,
      joinDate,
      isActive,
    } = req.body;

    // --------------------------------------------------
    // Check member
    // --------------------------------------------------

    const memberResult = await pool.query(
      `
      SELECT
        m.id,
        m.branch_id,
        m.user_id,
        m.email,
        b.gym_id
      FROM members m
      LEFT JOIN branches b ON b.id = m.branch_id
      WHERE m.id = $1
      LIMIT 1
      `,
      [id]
    );

    if (
      memberResult.rows.length === 0 ||
      (req.tenant?.gymId && memberResult.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    if (fullName !== undefined && (!fullName || !fullName.trim())) {
      return res.status(400).json({
        success: false,
        message: "Full name is required",
      });
    }

    if (dateOfBirth !== undefined && dateOfBirth) {
      const dob = new Date(dateOfBirth);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (isNaN(dob.getTime()) || dob > today) {
        return res.status(400).json({
          success: false,
          message: "Date of birth cannot be in the future",
        });
      }
    }

    // --------------------------------------------------
    // Validate new branch if provided
    // --------------------------------------------------

    if (branchId && branchId !== memberResult.rows[0].branch_id) {
      const bRes = await pool.query("SELECT id, gym_id FROM branches WHERE id = $1", [branchId]);
      if (
        bRes.rows.length === 0 ||
        (req.tenant?.gymId && bRes.rows[0].gym_id !== req.tenant.gymId)
      ) {
        return res.status(400).json({
          success: false,
          message: "Target branch not found in your gym",
        });
      }
    }

    let cleanPhone = undefined;
    if (phone !== undefined) {
      cleanPhone = sanitizePhone(phone);
      if (!cleanPhone || cleanPhone.length !== 10) {
        return res.status(400).json({
          success: false,
          message: "Phone number must be exactly 10 digits",
        });
      }
      if (!isValidPhone(cleanPhone)) {
        return res.status(400).json({
          success: false,
          message: "Phone number must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
        });
      }

      const targetGymId = (branchId && branchId !== memberResult.rows[0].branch_id)
        ? (await pool.query("SELECT gym_id FROM branches WHERE id = $1", [branchId])).rows[0]?.gym_id
        : memberResult.rows[0].gym_id;

      if (targetGymId) {
        const dupMember = await pool.query(
          `
          SELECT m.id
          FROM members m
          JOIN branches b ON b.id = m.branch_id
          WHERE b.gym_id = $1 AND m.phone = $2 AND m.id != $3
          LIMIT 1
          `,
          [targetGymId, cleanPhone, id]
        );

        if (dupMember.rows.length > 0) {
          return res.status(400).json({
            success: false,
            message: "A member with this phone number already exists in this gym",
          });
        }
      }
    }

    if (email !== undefined && email && email.trim()) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email.trim())) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid email address",
        });
      }
    }

    let cleanEmerPhone = undefined;
    if (emergencyContactPhone !== undefined && emergencyContactPhone && String(emergencyContactPhone).trim()) {
      cleanEmerPhone = sanitizePhone(emergencyContactPhone);
      if (cleanEmerPhone.length !== 10) {
        return res.status(400).json({
          success: false,
          message: "Emergency contact phone must be exactly 10 digits",
        });
      }
      if (!isValidPhone(cleanEmerPhone)) {
        return res.status(400).json({
          success: false,
          message: "Emergency contact phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9",
        });
      }
    }

    if (branchId !== undefined) {
      const branchResult = await pool.query(
        `
        SELECT
          id,
          is_active
        FROM branches
        WHERE id = $1
        LIMIT 1
        `,
        [branchId]
      );

      if (branchResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Branch not found",
        });
      }

      if (!branchResult.rows[0].is_active) {
        return res.status(400).json({
          success: false,
          message: "Cannot move member to an inactive branch",
        });
      }
    }

    // --------------------------------------------------
    // Update member
    // --------------------------------------------------

    const result = await pool.query(
      `
      UPDATE members
      SET
        branch_id = COALESCE($1::uuid, branch_id),
        referred_by = COALESCE($2::uuid, referred_by),
        date_of_birth = COALESCE($3::date, date_of_birth),
        gender = COALESCE($4::text, gender),
        country = COALESCE($16::text, country),
        state = CASE WHEN $17::text = '' THEN NULL ELSE COALESCE($17::text, state) END,
        city = CASE WHEN $18::text = '' THEN NULL ELSE COALESCE($18::text, city) END,
        address = CASE WHEN $5::text = '' THEN NULL ELSE COALESCE($5::text, address) END,
        pincode = CASE WHEN $19::text = '' THEN NULL ELSE COALESCE($19::text, pincode) END,
        profile_photo_url = CASE WHEN $6::text = '' THEN NULL ELSE COALESCE($6::text, profile_photo_url) END,
        emergency_contact_name = COALESCE($7::text, emergency_contact_name),
        emergency_contact_phone = COALESCE($8::text, emergency_contact_phone),
        full_name = COALESCE($9::text, full_name),
        email = COALESCE($10::text, email),
        phone = COALESCE($11::text, phone),
        health_notes = COALESCE($12::text, health_notes),
        join_date = COALESCE($13::date, join_date),
        is_active = COALESCE($14::boolean, is_active),
        updated_at = NOW()
      WHERE id = $15::uuid
      RETURNING
        id,
        branch_id,
        user_id,
        referred_by,
        date_of_birth,
        gender,
        country,
        state,
        city,
        address,
        pincode,
        profile_photo_url,
        emergency_contact_name,
        emergency_contact_phone,
        full_name,
        email,
        phone,
        health_notes,
        join_date,
        is_active,
        created_at,
        updated_at
      `,
      [
        branchId ?? null,
        referredBy ?? null,
        dateOfBirth ?? null,
        gender ?? null,
        typeof address === "string" ? address.trim() : null,
        profilePhotoUrl ?? null,
        emergencyContactName ?? null,
        emergencyContactPhone !== undefined ? (cleanEmerPhone ?? null) : null,
        fullName?.trim() || null,
        email?.trim().toLowerCase() || null,
        phone !== undefined ? cleanPhone : null,
        healthNotes ?? null,
        joinDate ?? null,
        isActive ?? null,
        id,
        typeof country === "string" ? country.trim() || null : null,
        typeof state === "string" ? state.trim() : null,
        typeof city === "string" ? city.trim() : null,
        typeof pincode === "string" ? pincode.trim() : null,
      ]
    );

    const updatedMember = result.rows[0];
    const originalEmail = memberResult.rows[0].email;

    // --------------------------------------------------
    // Update linked user if exists
    // --------------------------------------------------

    if (updatedMember.user_id) {
      await pool.query(
        `
        UPDATE users
        SET
          email = COALESCE($1::text, email),
          full_name = COALESCE($2::text, full_name),
          phone = COALESCE($3::text, phone),
          is_active = COALESCE($4::boolean, is_active),
          updated_at = NOW()
        WHERE id = $5::uuid
        `,
        [
          email?.trim().toLowerCase() || null,
          fullName?.trim() || null,
          phone?.trim() || null,
          isActive ?? null,
          updatedMember.user_id,
        ]
      );
    } else if (originalEmail && memberResult.rows[0].gym_id) {
      await pool.query(
        `
        UPDATE users
        SET
          email = COALESCE($1::text, email),
          full_name = COALESCE($2::text, full_name),
          phone = COALESCE($3::text, phone),
          is_active = COALESCE($4::boolean, is_active),
          updated_at = NOW()
        WHERE LOWER(email) = LOWER($5::text)
          AND gym_id = $6::uuid
          AND role_id IN (SELECT id FROM roles WHERE LOWER(name) = 'member')
        `,
        [
          email?.trim().toLowerCase() || null,
          fullName?.trim() || null,
          phone?.trim() || null,
          isActive ?? null,
          originalEmail,
          memberResult.rows[0].gym_id,
        ]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Member updated successfully",
      data: {
        member: updatedMember,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// DEACTIVATE MEMBER
// ======================================================

const deleteMember = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (req.user?.role_name !== "system-admin" && req.user?.role_name !== "super-admin" && req.user?.role_name !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to delete members",
      });
    }

    // Check ownership against tenant
    const checkRes = await pool.query(
      `SELECT m.id, b.gym_id FROM members m JOIN branches b ON b.id = m.branch_id WHERE m.id = $1`,
      [id]
    );

    if (
      checkRes.rows.length === 0 ||
      (req.tenant?.gymId && checkRes.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    const result = await pool.query(
      `
      UPDATE members
      SET
        is_active = false,
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        branch_id,
        full_name,
        email,
        phone,
        is_active,
        updated_at
      `,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Member deactivated successfully",
      data: {
        member: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// HARD DELETE MEMBER
// ======================================================

const hardDeleteMember = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Check ownership against tenant
    const checkRes = await pool.query(
      `SELECT m.id, b.gym_id FROM members m JOIN branches b ON b.id = m.branch_id WHERE m.id = $1`,
      [id]
    );

    if (
      checkRes.rows.length === 0 ||
      (req.tenant?.gymId && checkRes.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    // Check permissions
    if (req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin" && req.user.role_name !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to delete members",
      });
    }

    const result = await pool.query(
      `
      DELETE FROM members
      WHERE id = $1
      RETURNING id
      `,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Member deleted permanently",
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET MEMBER ACHIEVEMENTS
// ======================================================

const getMemberAchievements = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Verify member belongs to tenant gym
    const memberCheck = await pool.query(
      `SELECT m.id, b.gym_id FROM members m JOIN branches b ON b.id = m.branch_id WHERE m.id = $1`,
      [id]
    );

    if (
      memberCheck.rows.length === 0 ||
      (req.tenant?.gymId && memberCheck.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    // 1. Total attendance count
    const attendanceResult = await pool.query(
      `
      SELECT COUNT(*) as total_attendance, 
             MAX(check_in) as last_check_in
      FROM attendance
      WHERE member_id = $1
      `,
      [id]
    );

    const totalAttendance = parseInt(attendanceResult.rows[0].total_attendance, 10);
    const lastCheckIn = attendanceResult.rows[0].last_check_in;

    const achievements = [];

    // Basic achievements logic
    if (totalAttendance >= 1) {
      achievements.push({
        id: "first_visit",
        title: "First Steps",
        description: "Checked in for the first time",
        icon: "🎯",
        dateEarned: lastCheckIn // simplistic approximation
      });
    }

    if (totalAttendance >= 10) {
      achievements.push({
        id: "ten_visits",
        title: "Consistent Earner",
        description: "Checked in 10 times",
        icon: "⭐",
        dateEarned: lastCheckIn
      });
    }

    if (totalAttendance >= 50) {
      achievements.push({
        id: "fifty_visits",
        title: "Gym Rat",
        description: "Checked in 50 times",
        icon: "🏆",
        dateEarned: lastCheckIn
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        achievements,
        stats: {
          totalAttendance,
          lastCheckIn
        }
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// HOLD MEMBER FEES (FREEZE MEMBERSHIP)
// ======================================================

const holdMemberFees = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id: memberId } = req.params;
    const { startDate, endDate, durationDays, reason, freezeFee, paymentMode, paymentRef, notes } = req.body;

    // 1. Verify member belongs to tenant gym and branch
    const memberCheck = await client.query(
      `SELECT m.id, m.branch_id, b.gym_id 
       FROM members m 
       JOIN branches b ON b.id = m.branch_id 
       WHERE m.id = $1`,
      [memberId]
    );

    if (memberCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    const memberBranch = memberCheck.rows[0];
    if (req.tenant?.gymId && memberBranch.gym_id !== req.tenant.gymId) {
      return res.status(403).json({
        success: false,
        message: "You do not have access to this member's gym",
      });
    }
    if (req.tenant?.branchId && memberBranch.branch_id !== req.tenant.branchId) {
      return res.status(403).json({
        success: false,
        message: "You do not have access to this member's branch",
      });
    }

    // 2. Fetch current membership
    const memRes = await client.query(
      `
      SELECT 
        mm.id, mm.plan_id, mm.start_date, mm.end_date, mm.status,
        mm.freeze_start, mm.freeze_end,
        mp.name as plan_name, mp.max_freeze_days, COALESCE(mp.freeze_fee, 0) as plan_freeze_fee
      FROM member_memberships mm
      JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.member_id = $1
      ORDER BY 
        CASE 
          WHEN mm.status = 'on_hold' THEN 1
          WHEN mm.status = 'active' AND mm.end_date >= CURRENT_DATE THEN 2
          ELSE 3
        END ASC,
        mm.end_date DESC
      LIMIT 1
      `,
      [memberId]
    );

    if (memRes.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No active membership found for this member to put on hold.",
      });
    }

    const membership = memRes.rows[0];

    // Validate no overlapping freeze: cannot freeze if already on hold
    if (membership.status === "on_hold") {
      return res.status(400).json({
        success: false,
        message: "Member's membership is already on hold (frozen). A freeze cannot overlap another freeze.",
      });
    }

    // Check if membership is expired
    const todayStr = new Date().toISOString().slice(0, 10);
    const membershipEndStr = new Date(membership.end_date).toISOString().slice(0, 10);
    if (membership.status !== "active" || membershipEndStr < todayStr) {
      return res.status(400).json({
        success: false,
        message: "Cannot freeze an expired or inactive membership. Please renew first.",
      });
    }

    const formatLocalDate = (d) => {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    let startD = startDate ? new Date(startDate) : new Date();
    let endD;
    let daysToHold;

    if (endDate) {
      endD = new Date(endDate);
      const diffMs = endD.getTime() - startD.getTime();
      daysToHold = Math.round(diffMs / (1000 * 60 * 60 * 24));
      if (daysToHold <= 0) {
        return res.status(400).json({
          success: false,
          message: "Hold end date must be after hold start date. Frozen days cannot be negative or zero.",
        });
      }
    } else if (durationDays !== undefined && durationDays !== null) {
      daysToHold = parseInt(durationDays, 10);
      if (isNaN(daysToHold) || daysToHold <= 0) {
        return res.status(400).json({
          success: false,
          message: "Hold duration must be greater than 0 days. Frozen days cannot be negative or zero.",
        });
      }
      endD = new Date(startD);
      endD.setDate(startD.getDate() + daysToHold);
    } else {
      return res.status(400).json({
        success: false,
        message: "Hold end date or duration in days is required.",
      });
    }

    if (daysToHold <= 0) {
      return res.status(400).json({
        success: false,
        message: "Frozen days cannot be negative or zero.",
      });
    }

    // Validate max_freeze_days
    if (membership.max_freeze_days > 0 && daysToHold > membership.max_freeze_days) {
      return res.status(400).json({
        success: false,
        message: `Hold duration (${daysToHold} days) exceeds maximum allowed freeze limit of ${membership.max_freeze_days} days for this plan.`,
      });
    }

    const freezeStartStr = formatLocalDate(startD);
    const freezeEndStr = formatLocalDate(endD);

    // Projected expiry date preview: current end_date + daysToHold
    const curEndD = new Date(membership.end_date);
    const projectedEndD = new Date(curEndD);
    projectedEndD.setDate(curEndD.getDate() + daysToHold);
    const projectedEndDateStr = formatLocalDate(projectedEndD);

    // Freeze fee calculation
    const feeToCharge = freezeFee !== undefined && freezeFee !== null && freezeFee !== ""
      ? parseFloat(freezeFee)
      : parseFloat(membership.plan_freeze_fee || 0);

    if (isNaN(feeToCharge) || feeToCharge < 0) {
      return res.status(400).json({
        success: false,
        message: "Freeze fee cannot be negative.",
      });
    }

    await client.query("BEGIN");

    // While frozen, membership is paused (status = 'on_hold')
    const updateRes = await client.query(
      `
      UPDATE member_memberships
      SET 
        status = 'on_hold',
        freeze_start = $1,
        freeze_end = $2,
        updated_at = NOW()
      WHERE id = $3
      RETURNING *
      `,
      [freezeStartStr, freezeEndStr, membership.id]
    );

    let paymentRecord = null;
    let invoiceRecord = null;
    if (feeToCharge > 0) {
      const payRes = await client.query(
        `
        INSERT INTO payments (
          member_id,
          membership_id,
          branch_id,
          gym_id,
          amount,
          payment_mode,
          payment_ref,
          payment_date,
          notes,
          status,
          created_by
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, 'completed', $9)
        RETURNING *
        `,
        [
          memberId,
          membership.id,
          memberBranch.branch_id,
          memberBranch.gym_id,
          feeToCharge,
          paymentMode || "Cash",
          paymentRef || null,
          notes || (reason ? `Membership freeze fee: ${reason}` : "Membership freeze fee"),
          req.user.id,
        ]
      );
      paymentRecord = payRes.rows[0];

      const { invoiceNumber } = await generateNextInvoiceNumber(client, memberBranch.gym_id);
      const invRes = await client.query(
        `
        INSERT INTO invoices (
          invoice_number,
          payment_id,
          gym_id,
          branch_id,
          member_id,
          plan_name,
          amount,
          subtotal,
          total,
          taxable_amount,
          gst_rate,
          gst_type,
          cgst_amount,
          sgst_amount,
          igst_amount,
          total_tax,
          gstin,
          payment_mode,
          status,
          issued_date,
          issued_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 'intra', 0, 0, 0, 0, NULL, $11, 'paid', CURRENT_DATE, NOW())
        RETURNING *
        `,
        [
          invoiceNumber,
          paymentRecord.id,
          memberBranch.gym_id,
          memberBranch.branch_id,
          memberId,
          "Membership Freeze Fee",
          feeToCharge,
          feeToCharge,
          feeToCharge,
          feeToCharge,
          paymentMode || "Cash",
        ]
      );
      invoiceRecord = invRes.rows[0];
    }

    try {
      await client.query("SAVEPOINT audit_log_sp");
      await client.query(
        `
        INSERT INTO audit_logs (user_id, action, table_name, record_id, old_values, new_values)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          req.user.id,
          "HOLD_FEES",
          "member_memberships",
          membership.id,
          JSON.stringify({ status: membership.status, end_date: membership.end_date }),
          JSON.stringify({
            status: "on_hold",
            freeze_start: freezeStartStr,
            freeze_end: freezeEndStr,
            projected_end_date: projectedEndDateStr,
            freeze_fee: feeToCharge,
            reason: reason || "Membership paused / on hold",
          }),
        ]
      );
      await client.query("RELEASE SAVEPOINT audit_log_sp");
    } catch (auditErr) {
      await client.query("ROLLBACK TO SAVEPOINT audit_log_sp").catch(() => {});
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: `Membership placed on hold for ${daysToHold} day${daysToHold === 1 ? "" : "s"} (until ${freezeEndStr}). Attendance is blocked while frozen. ${feeToCharge > 0 ? `Freeze fee of ₹${feeToCharge} recorded.` : ""}`.trim(),
      data: {
        membership: updateRes.rows[0],
        projectedExpiryDate: projectedEndDateStr,
        freezeStart: freezeStartStr,
        freezeEnd: freezeEndStr,
        daysHeld: daysToHold,
        freezeFee: feeToCharge,
        payment: paymentRecord,
        invoice: invoiceRecord,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
};

// ======================================================
// RESUME MEMBER FEES (UNFREEZE MEMBERSHIP)
// ======================================================

const resumeMemberFees = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id: memberId } = req.params;
    const { resumeDate } = req.body;

    // 1. Verify member belongs to tenant gym and branch
    const memberCheck = await client.query(
      `SELECT m.id, m.branch_id, b.gym_id 
       FROM members m 
       JOIN branches b ON b.id = m.branch_id 
       WHERE m.id = $1`,
      [memberId]
    );

    if (memberCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    const memberBranch = memberCheck.rows[0];
    if (req.tenant?.gymId && memberBranch.gym_id !== req.tenant.gymId) {
      return res.status(403).json({
        success: false,
        message: "You do not have access to this member's gym",
      });
    }
    if (req.tenant?.branchId && memberBranch.branch_id !== req.tenant.branchId) {
      return res.status(403).json({
        success: false,
        message: "You do not have access to this member's branch",
      });
    }

    // 2. Fetch membership currently on hold
    const memRes = await client.query(
      `
      SELECT 
        mm.id, mm.plan_id, mm.start_date, mm.end_date, mm.status,
        mm.freeze_start, mm.freeze_end,
        mp.name as plan_name
      FROM member_memberships mm
      JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.member_id = $1 AND mm.status = 'on_hold'
      ORDER BY mm.end_date DESC
      LIMIT 1
      `,
      [memberId]
    );

    if (memRes.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No membership currently on hold found for this member.",
      });
    }

    const membership = memRes.rows[0];

    const formatLocalDate = (d) => {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const actualResumeDate = resumeDate ? new Date(resumeDate) : new Date();
    const freezeStartD = membership.freeze_start ? new Date(membership.freeze_start) : actualResumeDate;

    // Check if resumeDate < freeze_start
    if (actualResumeDate.getTime() < freezeStartD.getTime()) {
      return res.status(400).json({
        success: false,
        message: "Resume date cannot be earlier than the freeze start date.",
      });
    }

    // Calculate actual frozen days
    const diffMs = actualResumeDate.getTime() - freezeStartD.getTime();
    let actualFrozenDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
    if (actualFrozenDays <= 0) {
      actualFrozenDays = 1;
    }

    // On resume, extend end_date by the number of frozen days
    const curEnd = new Date(membership.end_date);
    const newEnd = new Date(curEnd);
    newEnd.setDate(curEnd.getDate() + actualFrozenDays);
    const newEndDateStr = formatLocalDate(newEnd);
    const actualResumeDateStr = formatLocalDate(actualResumeDate);

    await client.query("BEGIN");

    const updateRes = await client.query(
      `
      UPDATE member_memberships
      SET 
        status = CASE WHEN $1::date < CURRENT_DATE THEN 'expired' ELSE 'active' END,
        freeze_end = $2,
        end_date = $1,
        updated_at = NOW()
      WHERE id = $3
      RETURNING *
      `,
      [newEndDateStr, actualResumeDateStr, membership.id]
    );

    try {
      await client.query("SAVEPOINT audit_log_sp");
      await client.query(
        `
        INSERT INTO audit_logs (user_id, action, table_name, record_id, old_values, new_values)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          req.user.id,
          "RESUME_FEES",
          "member_memberships",
          membership.id,
          JSON.stringify({ status: membership.status, end_date: membership.end_date }),
          JSON.stringify({
            status: updateRes.rows[0].status,
            end_date: newEndDateStr,
            resumed_at: actualResumeDateStr,
            days_extended: actualFrozenDays,
          }),
        ]
      );
      await client.query("RELEASE SAVEPOINT audit_log_sp");
    } catch (auditErr) {
      await client.query("ROLLBACK TO SAVEPOINT audit_log_sp").catch(() => {});
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: `Membership resumed successfully. Expiry extended by ${actualFrozenDays} frozen day${actualFrozenDays === 1 ? "" : "s"} to ${newEndDateStr}. Attendance unblocked.`,
      data: {
        membership: updateRes.rows[0],
        newExpiryDate: newEndDateStr,
        frozenDays: actualFrozenDays,
        status: updateRes.rows[0].status,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
    client.release();
  }
};

module.exports = {
  createMember,
  getMembers,
  exportMembers,
  importMembers,
  holdMemberFees,
  resumeMemberFees,
  getMemberById,
  updateMember,
  deleteMember,
  hardDeleteMember,
  getMemberAchievements,
};
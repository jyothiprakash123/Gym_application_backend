const pool = require("../config/db");
const { resolveBranchAccess, canUserAccessBranch } = require("../middleware/tenantMiddleware");
const { appendCreatedAtDateFilter } = require("../utils/dateUtils");
const { resolvePlanLimits } = require("../utils/planLimits");
const notificationService = require("../services/notificationService");

const checkActiveBranchLimit = async (gymId) => {
  const planRes = await pool.query(
    `SELECT bp.name, bp.max_gyms, bp.max_branches
     FROM gyms g
     LEFT JOIN billing_plans bp ON bp.id = g.billing_plan_id
     WHERE g.id = $1
     LIMIT 1`,
    [gymId]
  );

  const planRow = planRes.rows[0] || { name: "Starter" };
  const limits = resolvePlanLimits(planRow);

  if (limits.maxBranches === -1) {
    return { allowed: true, limits };
  }

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS count FROM branches WHERE gym_id = $1 AND is_active = true`,
    [gymId]
  );
  const activeCount = countRes.rows[0]?.count || 0;

  if (activeCount >= limits.maxBranches) {
    const key = limits.planName.toLowerCase();
    const message =
      key === "pro"
        ? "Your Pro plan supports up to 5 active branches. Please upgrade to Enterprise to add more branches."
        : key === "enterprise"
          ? `Your Enterprise plan limit of ${limits.maxBranches} active branch(es) has been reached.`
          : `Your ${limits.planName} plan supports only ${limits.maxBranches} branch. Please upgrade your plan to add more branches.`;
    return { allowed: false, message, limits };
  }

  return { allowed: true, limits };
};

// ======================================================
// CREATE BRANCH
// ======================================================

const createBranch = async (req, res, next) => {
  try {
    const {
      gymId: clientGymId,
      managerId,
      name,
      country,
      state,
      city,
      address,
      pincode,
      phone,
      email,
      openingTime,
      closingTime,
    } = req.body;

    // ----------------------------------------------
    // 1. Permission check
    // ----------------------------------------------

    if (req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin") {
      return res.status(403).json({
        success: false,
        message: "Only super-admin can create branches",
      });
    }

    // ----------------------------------------------
    // 2. Resolve & Force Tenant Gym ID
    // ----------------------------------------------

    // Super-admin MUST use their own gym_id, never trust client-sent gymId
    const effectiveGymId = req.tenant?.gymId || (req.tenant?.isSystemAdmin ? clientGymId : req.user.gym_id);

    if (!effectiveGymId || !name) {
      return res.status(400).json({
        success: false,
        message: "gymId and name are required",
      });
    }

    // ----------------------------------------------
    // 3. Verify gym exists and is active
    // ----------------------------------------------

    const gymResult = await pool.query(
      `
      SELECT id, name, is_active
      FROM gyms
      WHERE id = $1
      LIMIT 1
      `,
      [effectiveGymId]
    );

    if (gymResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    const gym = gymResult.rows[0];

    if (!gym.is_active) {
      return res.status(400).json({
        success: false,
        message: "Gym is inactive",
      });
    }

    const branchLimitCheck = await checkActiveBranchLimit(effectiveGymId);
    if (!branchLimitCheck.allowed) {
      return res.status(403).json({
        success: false,
        code: "PLAN_BRANCH_LIMIT_REACHED",
        message: branchLimitCheck.message,
      });
    }

    // ----------------------------------------------
    // 4. Validate manager if provided
    // ----------------------------------------------

    if (managerId) {
      const managerResult = await pool.query(
        `
        SELECT
          u.id,
          u.full_name,
          u.is_active,
          u.gym_id,
          r.name AS role_name
        FROM users u
        LEFT JOIN roles r
          ON r.id = u.role_id
        WHERE u.id = $1
        LIMIT 1
        `,
        [managerId]
      );

      if (managerResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Manager not found",
        });
      }

      const manager = managerResult.rows[0];

      if (manager.gym_id && effectiveGymId && manager.gym_id !== effectiveGymId) {
        return res.status(403).json({
          success: false,
          message: "Manager belongs to another gym",
        });
      }

      if (!manager.is_active) {
        return res.status(400).json({
          success: false,
          message: "Manager account is inactive",
        });
      }

      if (manager.role_name !== "admin") {
        return res.status(400).json({
          success: false,
          message: "Branch manager must have admin role",
        });
      }
    }

    // ----------------------------------------------
    // 5. Create branch
    // ----------------------------------------------

    const branchResult = await pool.query(
      `
      INSERT INTO branches (
        gym_id,
        manager_id,
        name,
        country,
        state,
        city,
        address,
        pincode,
        phone,
        email,
        opening_time,
        closing_time,
        created_by
      )
      VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11, $12, $13
      )
      RETURNING
        id,
        gym_id,
        manager_id,
        name,
        country,
        state,
        city,
        address,
        pincode,
        phone,
        email,
        opening_time,
        closing_time,
        is_active,
        created_by,
        created_at,
        updated_at
      `,
      [
        effectiveGymId,
        managerId || null,
        name.trim(),
        country ? country.trim() : "India",
        state ? state.trim() : null,
        city ? city.trim() : null,
        address ? address.trim() : null,
        pincode ? String(pincode).trim() : null,
        phone || null,
        email ? email.trim().toLowerCase() : null,
        openingTime || null,
        closingTime || null,
        req.user?.id || null,
      ]
    );

    const createdBranch = branchResult.rows[0];

    try {
      const recipients = new Map();
      if (createdBranch.email) {
        recipients.set(createdBranch.email, null);
      }
      if (managerId) {
        const mgrRes = await pool.query(
          `SELECT email, full_name FROM users WHERE id = $1 LIMIT 1`,
          [managerId]
        );
        const mgr = mgrRes.rows[0];
        if (mgr?.email) {
          recipients.set(mgr.email.trim().toLowerCase(), mgr.full_name || null);
        }
      }

      for (const [recipientEmail, recipientName] of recipients.entries()) {
        await notificationService.sendBranchCreated({
          gymId: effectiveGymId,
          email: recipientEmail,
          branchName: createdBranch.name,
          gymName: gymResult.rows[0]?.name || "FlexAura",
          recipientName,
        });
      }
    } catch (mailErr) {
      console.error("[createBranch] Non-blocking email notification error:", mailErr.message);
    }

    return res.status(201).json({
      success: true,
      message: "Branch created successfully",
      data: {
        branch: createdBranch,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET ALL BRANCHES
// ======================================================

const getBranches = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || "";
    const gymId = req.query.gymId;
    const offset = (page - 1) * limit;

    let baseQuery = `FROM branches b LEFT JOIN gyms g ON b.gym_id = g.id LEFT JOIN users cb ON cb.id = b.created_by`;
    let countParams = [];
    let dataParams = [];
    let conditions = [];

    // Tenant Gym Isolation
    if (req.tenant?.gymId) {
      conditions.push(`b.gym_id = $${countParams.length + 1}`);
      countParams.push(req.tenant.gymId);
      dataParams.push(req.tenant.gymId);
    } else if (!req.tenant?.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view branches",
      });
    }

    // Shared branch-access helper (Day 2 Prompt 2)
    const branchAccess = resolveBranchAccess(req);
    if (branchAccess.type === "BRANCH" && branchAccess.branchId) {
      conditions.push(`b.id = $${countParams.length + 1}`);
      countParams.push(branchAccess.branchId);
      dataParams.push(branchAccess.branchId);
    }

    // Gym Filter Condition for system-admin
    if (req.tenant?.isSystemAdmin && gymId) {
      conditions.push(`b.gym_id = $${countParams.length + 1}`);
      countParams.push(gymId);
      dataParams.push(gymId);
    }

    // Search Condition
    if (search) {
      const searchStr = `%${search}%`;
      const searchCondition = `(b.name ILIKE $${countParams.length + 1} OR b.city ILIKE $${countParams.length + 1} OR b.email ILIKE $${countParams.length + 1} OR b.phone ILIKE $${countParams.length + 1})`;
      conditions.push(searchCondition);
      countParams.push(searchStr);
      dataParams.push(searchStr);
    }

    appendCreatedAtDateFilter(conditions, [countParams, dataParams], "b.created_at", req.query);

    if (conditions.length > 0) {
      baseQuery += ` WHERE ` + conditions.join(" AND ");
    }

    const ALLOWED_SORT_FIELDS = {
      name: "b.name",
      phone: "b.phone",
      city: "b.city",
      is_active: "b.is_active",
      created_at: "b.created_at",
    };
    const sortField = ALLOWED_SORT_FIELDS[req.query.sort_by] || "b.created_at";
    const sortDir = req.query.sort_dir === "asc" ? "ASC" : "DESC";

    // Total & Stats Query
    const statsQuery = `
      SELECT
        COUNT(*)::int AS total_items,
        COUNT(CASE WHEN b.is_active = true THEN 1 END)::int AS active_items,
        COUNT(CASE WHEN b.is_active = false THEN 1 END)::int AS inactive_items
      ${baseQuery}
    `;
    const statsResult = await pool.query(statsQuery, countParams);
    const totalItems = parseInt(statsResult.rows[0]?.total_items, 10) || 0;
    const activeBranches = parseInt(statsResult.rows[0]?.active_items, 10) || 0;
    const inactiveBranches = parseInt(statsResult.rows[0]?.inactive_items, 10) || 0;
    const totalPages = Math.ceil(totalItems / limit);

    // Data Query
    dataParams.push(limit, offset);
    const limitOffsetCondition = ` LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`;

    const dataQuery = `
      SELECT
        b.id,
        b.gym_id,
        b.manager_id,
        b.name,
        b.country,
        b.state,
        b.city,
        b.address,
        b.pincode,
        b.phone,
        b.email,
        b.opening_time,
        b.closing_time,
        b.is_active,
        b.created_by,
        cb.full_name AS created_by_name,
        b.created_at,
        b.updated_at,
        g.name as gym_name
      ${baseQuery}
      ORDER BY ${sortField} ${sortDir}
      ${limitOffsetCondition}
    `;

    const result = await pool.query(dataQuery, dataParams);

    return res.status(200).json({
      success: true,
      data: {
        branches: result.rows,
        stats: {
          totalBranches: totalItems,
          activeBranches,
          inactiveBranches,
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
// GET SINGLE BRANCH
// ======================================================

const getBranchById = async (req, res, next) => {
  try {
    const { id } = req.params;

    let query = `
      SELECT
        b.id,
        b.gym_id,
        b.manager_id,
        b.name,
        b.country,
        b.state,
        b.city,
        b.address,
        b.pincode,
        b.phone,
        b.email,
        b.opening_time,
        b.closing_time,
        b.is_active,
        b.created_by,
        cb.full_name AS created_by_name,
        b.created_at,
        b.updated_at,
        g.name as gym_name
      FROM branches b
      LEFT JOIN gyms g ON g.id = b.gym_id
      LEFT JOIN users cb ON cb.id = b.created_by
      WHERE b.id = $1
    `;
    const params = [id];

    if (req.tenant?.gymId) {
      params.push(req.tenant.gymId);
      query += ` AND b.gym_id = $${params.length}`;
    } else if (!req.tenant?.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view branches",
      });
    }

    // Shared branch-access helper (Day 2 Prompt 2)
    const branchAccess = resolveBranchAccess(req);
    if (branchAccess.type === "BRANCH" && branchAccess.branchId) {
      params.push(branchAccess.branchId);
      query += ` AND b.id = $${params.length}`;
    }

    query += ` LIMIT 1`;

    const result = await pool.query(query, params);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        branch: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPDATE BRANCH
// ======================================================

const updateBranch = async (req, res, next) => {
  try {
    const { id } = req.params;

    const {
      managerId,
      name,
      country,
      state,
      city,
      address,
      pincode,
      phone,
      email,
      openingTime,
      closingTime,
      isActive,
    } = req.body;

    // ----------------------------------------------
    // Find branch with tenant access control
    // ----------------------------------------------

    const branchResult = await pool.query(
      `
      SELECT id, gym_id, manager_id, is_active
      FROM branches
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );

    if (branchResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    const branch = branchResult.rows[0];

    // Tenant Gym Isolation
    if (req.tenant?.gymId && branch.gym_id !== req.tenant.gymId) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    // Role scoping using shared branch-access helper (Day 2 Prompt 2)
    if (req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin" && req.user.role_name !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to update branches",
      });
    }

    if (!canUserAccessBranch(req.user, branch)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to update this branch",
      });
    }

    // ----------------------------------------------
    // Only Super Admin can change manager
    // ----------------------------------------------

    if (
      managerId !== undefined &&
      req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "Only super-admin can change branch manager",
      });
    }

    // ----------------------------------------------
    // Validate new manager
    // ----------------------------------------------

    if (managerId) {
      const managerResult = await pool.query(
        `
        SELECT
          u.id,
          u.gym_id,
          u.is_active,
          r.name AS role_name
        FROM users u
        LEFT JOIN roles r
          ON r.id = u.role_id
        WHERE u.id = $1
        LIMIT 1
        `,
        [managerId]
      );

      if (managerResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Manager not found",
        });
      }

      const manager = managerResult.rows[0];

      if (manager.gym_id && branch.gym_id && manager.gym_id !== branch.gym_id) {
        return res.status(403).json({
          success: false,
          message: "Manager belongs to another gym",
        });
      }

      if (manager.role_name !== "admin") {
        return res.status(400).json({
          success: false,
          message: "Branch manager must have admin role",
        });
      }

      if (!manager.is_active) {
        return res.status(400).json({
          success: false,
          message: "Manager account is inactive",
        });
      }
    }

    if (isActive === true && branch.is_active === false) {
      const branchLimitCheck = await checkActiveBranchLimit(branch.gym_id);
      if (!branchLimitCheck.allowed) {
        return res.status(403).json({
          success: false,
          code: "PLAN_BRANCH_LIMIT_REACHED",
          message: branchLimitCheck.message,
        });
      }
    }

    // ----------------------------------------------
    // Update
    // ----------------------------------------------

    const result = await pool.query(
      `
      UPDATE branches
      SET
        manager_id = COALESCE($1, manager_id),
        name = COALESCE($2, name),
        country = COALESCE($11, country),
        state = CASE WHEN $12 = '' THEN NULL ELSE COALESCE($12, state) END,
        city = CASE WHEN $4 = '' THEN NULL ELSE COALESCE($4, city) END,
        address = CASE WHEN $3 = '' THEN NULL ELSE COALESCE($3, address) END,
        pincode = CASE WHEN $13 = '' THEN NULL ELSE COALESCE($13, pincode) END,
        phone = COALESCE($5, phone),
        email = COALESCE($6, email),
        opening_time = COALESCE($7, opening_time),
        closing_time = COALESCE($8, closing_time),
        is_active = COALESCE($9, is_active),
        updated_at = NOW()
      WHERE id = $10
      RETURNING
        id,
        gym_id,
        manager_id,
        name,
        country,
        state,
        city,
        address,
        pincode,
        phone,
        email,
        opening_time,
        closing_time,
        is_active,
        created_at,
        updated_at
      `,
      [
        managerId,
        name ? name.trim() : null,
        typeof address === "string" ? address.trim() : null,
        typeof city === "string" ? city.trim() : null,
        phone,
        email ? email.trim().toLowerCase() : null,
        openingTime,
        closingTime,
        isActive,
        id,
        typeof country === "string" ? country.trim() || null : null,
        typeof state === "string" ? state.trim() : null,
        typeof pincode === "string" ? pincode.trim() : null,
      ]
    );

    return res.status(200).json({
      success: true,
      message: "Branch updated successfully",
      data: {
        branch: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// DEACTIVATE BRANCH
// ======================================================

const deleteBranch = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin") {
      return res.status(403).json({
        success: false,
        message: "Only super-admin can deactivate branches",
      });
    }

    // Check branch existence and tenant ownership
    const branchCheck = await pool.query(`SELECT id, gym_id FROM branches WHERE id = $1 LIMIT 1`, [id]);
    if (
      branchCheck.rows.length === 0 ||
      (req.tenant?.gymId && branchCheck.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    const result = await pool.query(
      `
      UPDATE branches
      SET
        is_active = false,
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        gym_id,
        manager_id,
        name,
        is_active,
        updated_at
      `,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: "Branch deactivated successfully",
      data: {
        branch: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// HARD DELETE BRANCH
// ======================================================

const hardDeleteBranch = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (req.user.role_name !== "system-admin" && req.user.role_name !== "super-admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to delete branches",
      });
    }

    // Check branch existence and tenant ownership
    const branchCheck = await pool.query(`SELECT id, gym_id FROM branches WHERE id = $1 LIMIT 1`, [id]);
    if (
      branchCheck.rows.length === 0 ||
      (req.tenant?.gymId && branchCheck.rows[0].gym_id !== req.tenant.gymId)
    ) {
      return res.status(404).json({
        success: false,
        message: "Branch not found",
      });
    }

    const result = await pool.query(
      `
      DELETE FROM branches
      WHERE id = $1
      RETURNING id
      `,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: "Branch deleted permanently",
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createBranch,
  getBranches,
  getBranchById,
  updateBranch,
  deleteBranch,
  hardDeleteBranch,
};
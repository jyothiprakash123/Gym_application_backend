const bcrypt = require("bcryptjs");
const pool = require("../config/db");
const { resolvePlanLimits } = require("../utils/planLimits");
const { validatePasswordStrength } = require("../utils/passwordPolicy");
const notificationService = require("../services/notificationService");

// ======================================================
// CREATE GYM
// ======================================================

const createGym = async (req, res, next) => {
  let client;
  try {
    const {
      name,
      logoUrl,
      email,
      phone,
      address,
      city,
      state,
      country,
      pincode,
      billingPlanId,
      billingCycle,
      createUser = false,
      useGymContactForUser = false,
      user: userInput = {},
    } = req.body;

    // --------------------------------------------------
    // 1. Validate Gym Fields
    // --------------------------------------------------

    if (!name || !String(name).trim()) {
      return res.status(400).json({
        success: false,
        message: "Gym name is required",
      });
    }

    if (!email || !String(email).trim()) {
      return res.status(400).json({
        success: false,
        message: "Gym email is required",
      });
    }

    if (!phone || !String(phone).trim()) {
      return res.status(400).json({
        success: false,
        message: "Gym phone number is required",
      });
    }

    const normalizedGymEmail = String(email).trim().toLowerCase();
    const normalizedGymPhone = String(phone).trim();

    // --------------------------------------------------
    // 2. Only System Admin or permitted Super Admin
    // --------------------------------------------------

    const isSystemAdmin = req.user.role_name === "system-admin";
    const isSuperAdmin = req.user.role_name === "super-admin";

    if (!isSystemAdmin && !isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: "Only System Admin or permitted Super Admin can create gyms",
      });
    }

    if (isSuperAdmin && !req.user.can_create_gym) {
      return res.status(403).json({
        success: false,
        code: "GYM_CREATION_NOT_PERMITTED",
        message: "You do not have permission to create gyms. Contact System Admin to grant Gym Creation permission.",
      });
    }

    // --------------------------------------------------
    // 2b. Validate Optional Associated User Fields
    // --------------------------------------------------

    const shouldCreateUser = Boolean(createUser);
    const shouldUseGymContact = Boolean(
      useGymContactForUser || userInput?.useGymContactForUser
    );

    let userToCreate = null;
    if (shouldCreateUser) {
      const resolvedFullName = userInput?.fullName
        ? String(userInput.fullName).trim()
        : "";
      const resolvedUserEmail = shouldUseGymContact
        ? normalizedGymEmail
        : userInput?.email
        ? String(userInput.email).trim().toLowerCase()
        : "";
      const resolvedUserPhone = shouldUseGymContact
        ? normalizedGymPhone
        : userInput?.phone
        ? String(userInput.phone).trim()
        : "";
      const resolvedPassword = userInput?.password
        ? String(userInput.password)
        : "";
      const requestedRoleId = userInput?.roleId || userInput?.role_id || null;

      if (!resolvedFullName) {
        return res.status(400).json({
          success: false,
          message: "User full name is required when creating an associated user",
        });
      }

      if (!resolvedUserEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolvedUserEmail)) {
        return res.status(400).json({
          success: false,
          message: "A valid user email is required",
        });
      }

      if (resolvedUserPhone) {
        const cleanUserPhone = resolvedUserPhone.replace(/\D/g, "");
        if (cleanUserPhone.length < 10 || cleanUserPhone.length > 15) {
          return res.status(400).json({
            success: false,
            message: "User phone number must be between 10 and 15 digits",
          });
        }
      }

      const passCheck = validatePasswordStrength(resolvedPassword);
      if (!passCheck.isValid) {
        return res.status(400).json({
          success: false,
          message: passCheck.error,
        });
      }

      let roleRow = null;
      if (requestedRoleId && String(requestedRoleId).trim() !== "") {
        const roleRes = await pool.query(
          `SELECT id, name FROM roles WHERE id = $1::uuid LIMIT 1`,
          [String(requestedRoleId).trim()]
        );
        roleRow = roleRes.rows[0] || null;
        if (!roleRow) {
          return res.status(400).json({
            success: false,
            message: "Selected user role does not exist",
          });
        }
      } else {
        const defaultRoleRes = await pool.query(
          `SELECT id, name FROM roles WHERE name = 'super-admin' LIMIT 1`
        );
        roleRow = defaultRoleRes.rows[0] || null;
        if (!roleRow) {
          return res.status(500).json({
            success: false,
            message: "Default role 'super-admin' was not found",
          });
        }
      }

      const targetRoleName = roleRow.name?.toLowerCase();
      if (targetRoleName === "system-admin") {
        return res.status(403).json({
          success: false,
          message: "Creating a user with the System Admin role is not allowed",
        });
      }

      const existingUserRes = await pool.query(
        `SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`,
        [resolvedUserEmail]
      );
      if (existingUserRes.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `A user with email "${resolvedUserEmail}" already exists`,
        });
      }

      const canCreateGymFlag =
        isSystemAdmin && targetRoleName === "super-admin"
          ? Boolean(userInput?.canCreateGym ?? userInput?.can_create_gym)
          : false;

      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(resolvedPassword, salt);

      userToCreate = {
        fullName: resolvedFullName,
        email: resolvedUserEmail,
        phone: resolvedUserPhone || null,
        passwordHash: hashedPassword,
        roleId: roleRow.id,
        canCreateGym: canCreateGymFlag,
      };
    }

    let resolvedBillingPlanId = billingPlanId || null;

    if (isSuperAdmin) {
      // Check subscription-based gym limit for the Super Admin's subscribed plan
      const planRes = await pool.query(
        `SELECT bp.id, bp.name, bp.max_gyms, bp.max_branches
         FROM gyms g
         LEFT JOIN billing_plans bp ON bp.id = g.billing_plan_id
         WHERE g.id = $1
         LIMIT 1`,
        [req.user.gym_id]
      );
      const planRow = planRes.rows[0] || { name: req.user.billing_plan_name || "Starter" };
      if (!resolvedBillingPlanId && planRow.id) {
        resolvedBillingPlanId = planRow.id;
      }

      const limits = resolvePlanLimits(planRow);
      if (limits.maxGyms !== -1) {
        const gymCountRes = await pool.query(
          `SELECT COUNT(*)::int AS count
           FROM gyms
           WHERE (owner_id = $1 OR id = $2) AND is_active = true`,
          [req.user.id, req.user.gym_id]
        );
        const currentGymCount = gymCountRes.rows[0]?.count || 0;
        if (currentGymCount >= limits.maxGyms) {
          return res.status(403).json({
            success: false,
            code: "PLAN_GYM_LIMIT_REACHED",
            message:
              limits.planName.toLowerCase() === "enterprise"
                ? `Your Enterprise plan limit of ${limits.maxGyms} gym(s) has been reached.`
                : `Your ${limits.planName} plan supports only ${limits.maxGyms} gym. Please upgrade to Enterprise to create more gyms.`,
          });
        }
      }
    }

    // --------------------------------------------------
    // 3. Create gym, default branch, and optional user atomically
    // --------------------------------------------------

    const resolvedBillingCycle =
      String(billingCycle || "").toLowerCase() === "yearly"
        ? "yearly"
        : "monthly";

    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `
      INSERT INTO gyms (
        owner_id,
        name,
        logo_url,
        email,
        phone,
        address,
        city,
        state,
        country,
        pincode,
        billing_plan_id,
        billing_cycle,
        created_by
      )
      VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8, $9, $10, $11, $12, $13
      )
      RETURNING
        id,
        owner_id,
        name,
        logo_url,
        email,
        phone,
        address,
        city,
        state,
        country,
        pincode,
        billing_plan_id,
        billing_cycle,
        created_by,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended,
        created_at,
        updated_at
      `,
      [
        req.user.id,
        name.trim(),
        logoUrl || null,
        normalizedGymEmail,
        normalizedGymPhone,
        address ? address.trim() : null,
        city || null,
        state || null,
        country || null,
        pincode ? String(pincode).trim() : null,
        resolvedBillingPlanId,
        resolvedBillingCycle,
        req.user.id,
      ]
    );

    let createdGym = result.rows[0];

    // Automatically provision a default "Main Branch" so single-location / Starter gyms
    // can immediately add plans, members, payments, and attendance.
    const defaultBranchRes = await client.query(
      `
      INSERT INTO branches (
        gym_id,
        name,
        phone,
        email,
        city,
        is_active,
        created_by
      )
      VALUES ($1, 'Main Branch', $2, $3, $4, true, $5)
      RETURNING id, name, gym_id, is_active
      `,
      [
        createdGym.id,
        normalizedGymPhone,
        normalizedGymEmail,
        city || null,
        req.user.id,
      ]
    );

    const defaultBranch = defaultBranchRes.rows[0];
    let createdUser = null;

    if (userToCreate) {
      const userRes = await client.query(
        `
        INSERT INTO users (
          email,
          password_hash,
          full_name,
          phone,
          role_id,
          gym_id,
          branch_id,
          can_create_gym,
          is_active
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
        RETURNING id, email, full_name, phone, role_id, gym_id, branch_id, can_create_gym, is_active, created_at
        `,
        [
          userToCreate.email,
          userToCreate.passwordHash,
          userToCreate.fullName,
          userToCreate.phone,
          userToCreate.roleId,
          createdGym.id,
          defaultBranch.id,
          userToCreate.canCreateGym,
        ]
      );
      createdUser = userRes.rows[0];

      // When System Admin creates a gym with an associated user, assign that user as gym owner & branch manager.
      // When Super Admin creates an additional gym, retain Super Admin as owner_id so they keep visibility.
      if (isSystemAdmin) {
        const updatedGymRes = await client.query(
          `UPDATE gyms SET owner_id = $1 WHERE id = $2 RETURNING owner_id`,
          [createdUser.id, createdGym.id]
        );
        if (updatedGymRes.rows[0]) {
          createdGym = { ...createdGym, owner_id: updatedGymRes.rows[0].owner_id };
        }
        await client.query(
          `UPDATE branches SET manager_id = $1 WHERE id = $2`,
          [createdUser.id, defaultBranch.id]
        );
      }
    }

    await client.query("COMMIT");

    try {
      if (createdUser) {
        await notificationService.sendGymOnboardingCredentials({
          gymId: createdGym.id,
          email: createdUser.email,
          fullName: createdUser.full_name,
          gymName: createdGym.name,
          branchName: defaultBranch.name,
          temporaryPassword: userInput?.password || "",
        });
        if (createdGym.email && createdGym.email !== createdUser.email) {
          await notificationService.sendGymCreated({
            gymId: createdGym.id,
            email: createdGym.email,
            gymName: createdGym.name,
            branchName: defaultBranch.name,
          });
        }
      } else if (createdGym.email) {
        await notificationService.sendGymCreated({
          gymId: createdGym.id,
          email: createdGym.email,
          gymName: createdGym.name,
          branchName: defaultBranch.name,
        });
      }
    } catch (mailErr) {
      console.error("[createGym] Non-blocking email notification error:", mailErr.message);
    }

    return res.status(201).json({
      success: true,
      message: createdUser
        ? "Gym and associated user created successfully"
        : "Gym created successfully",
      data: {
        gym: createdGym,
        defaultBranch,
        ...(createdUser ? { user: createdUser } : {}),
      },
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }
    next(error);
  } finally {
    if (client) {
      client.release();
    }
  }
};

// ======================================================
// GET ALL GYMS
// ======================================================

const getGyms = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const offset = (page - 1) * limit;
    const search = req.query.search || "";
    const sort_by = req.query.sort_by || "created_at";
    const sort_dir = req.query.sort_dir === "asc" ? "ASC" : "DESC";

    // Validate sort field
    const allowedSortFields = ["name", "email", "phone", "city", "is_active", "is_suspended", "created_at"];
    const sortField = allowedSortFields.includes(sort_by) ? sort_by : "created_at";

    const gymId = req.query.gymId;
    const status = req.query.status || null;
    const date = req.query.date || null;
    const startDate = req.query.startDate || null;
    const endDate = req.query.endDate || null;
    const isValidDateStr = (val) => typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val);

    let baseQuery = `FROM gyms`;
    let conditions = [];
    let countParams = [];
    let queryParams = [];

    // Non-system-admin users can only view their own gym
    if (req.user.role_name !== "system-admin") {
      conditions.push(`(id = $${countParams.length + 1} OR owner_id = $${countParams.length + 2})`);
      countParams.push(req.user.gym_id, req.user.id);
      queryParams.push(req.user.gym_id, req.user.id);
    } else if (gymId && gymId !== "all" && gymId.trim() !== "") {
      conditions.push(`id = $${countParams.length + 1}`);
      countParams.push(gymId);
      queryParams.push(gymId);
    }

    if (status === "active") {
      conditions.push(`is_active = true AND COALESCE(is_suspended, false) = false`);
    } else if (status === "inactive") {
      conditions.push(`is_active = false`);
    } else if (status === "suspended") {
      conditions.push(`COALESCE(is_suspended, false) = true`);
    }

    if (isValidDateStr(startDate) && isValidDateStr(endDate)) {
      conditions.push(
        `(created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $${countParams.length + 1}::date AND $${countParams.length + 2}::date`
      );
      countParams.push(startDate, endDate);
      queryParams.push(startDate, endDate);
    } else if (isValidDateStr(startDate)) {
      conditions.push(`(created_at AT TIME ZONE 'Asia/Kolkata')::date >= $${countParams.length + 1}::date`);
      countParams.push(startDate);
      queryParams.push(startDate);
    } else if (isValidDateStr(endDate)) {
      conditions.push(`(created_at AT TIME ZONE 'Asia/Kolkata')::date <= $${countParams.length + 1}::date`);
      countParams.push(endDate);
      queryParams.push(endDate);
    } else if (isValidDateStr(date)) {
      conditions.push(`(created_at AT TIME ZONE 'Asia/Kolkata')::date = $${countParams.length + 1}::date`);
      countParams.push(date);
      queryParams.push(date);
    }

    if (search) {
      const searchCondition = `(name ILIKE $${countParams.length + 1} OR email ILIKE $${countParams.length + 1} OR phone ILIKE $${countParams.length + 1} OR city ILIKE $${countParams.length + 1})`;
      conditions.push(searchCondition);
      countParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
    }

    if (conditions.length > 0) {
      baseQuery += ` WHERE ` + conditions.join(" AND ");
    }

    const statsQuery = `
      SELECT
        COUNT(*)::int AS total_items,
        COUNT(CASE WHEN is_active = true AND COALESCE(is_suspended, false) = false THEN 1 END)::int AS active_items,
        COUNT(CASE WHEN is_active = false THEN 1 END)::int AS inactive_items,
        COUNT(CASE WHEN COALESCE(is_suspended, false) = true THEN 1 END)::int AS suspended_items
      ${baseQuery}
    `;
    
    let dataQuery = `
      SELECT
        id,
        owner_id,
        name,
        logo_url,
        email,
        phone,
        address,
        city,
        state,
        country,
        pincode,
        billing_plan_id,
        (SELECT name FROM billing_plans WHERE id = gyms.billing_plan_id) AS billing_plan_name,
        (SELECT full_name FROM users WHERE id = COALESCE(gyms.created_by, gyms.owner_id)) AS created_by_name,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended,
        suspended_reason,
        suspended_at,
        created_at,
        updated_at
      ${baseQuery}
      ORDER BY ${sortField} ${sort_dir} 
      LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}
    `;

    queryParams.push(limit, offset);

    const statsResult = await pool.query(statsQuery, countParams);
    const total = parseInt(statsResult.rows[0]?.total_items, 10) || 0;
    const activeGyms = parseInt(statsResult.rows[0]?.active_items, 10) || 0;
    const inactiveGyms = parseInt(statsResult.rows[0]?.inactive_items, 10) || 0;
    const suspendedGyms = parseInt(statsResult.rows[0]?.suspended_items, 10) || 0;

    const result = await pool.query(dataQuery, queryParams);

    return res.status(200).json({
      success: true,
      data: {
        gyms: result.rows,
        stats: {
          totalGyms: total,
          activeGyms,
          inactiveGyms,
          suspendedGyms,
        },
        pagination: {
          totalItems: total,
          total,
          page,
          currentPage: page,
          limit,
          totalPages: Math.ceil(total / limit) || 1,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET GYM BY ID
// ======================================================

const getGymById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `
      SELECT
        id,
        owner_id,
        name,
        logo_url,
        email,
        phone,
        address,
        city,
        state,
        country,
        pincode,
        billing_plan_id,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended,
        suspended_reason,
        suspended_at,
        created_at,
        updated_at
      FROM gyms
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        gym: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPDATE GYM
// ======================================================

const updateGym = async (req, res, next) => {
  try {
    const { id } = req.params;

    const {
      name,
      logoUrl,
      email,
      phone,
      address,
      city,
      state,
      country,
      pincode,
      billingPlanId,
      isActive,
      isSuspended,
      suspendedReason,
    } = req.body;

    if (email !== undefined && !String(email || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "Gym email is required",
      });
    }

    if (phone !== undefined && !String(phone || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "Gym phone number is required",
      });
    }

    // Only system-admin can change suspension state
    const canModifySuspension = req.user.role_name === "system-admin";
    const nextIsSuspended =
      canModifySuspension && typeof isSuspended === "boolean" ? isSuspended : null;
    const nextSuspendedReason =
      nextIsSuspended === true
        ? (typeof suspendedReason === "string" ? suspendedReason.trim() || null : null)
        : nextIsSuspended === false
        ? null
        : undefined;

    // --------------------------------------------------
    // Check gym
    // --------------------------------------------------

    const gymResult = await pool.query(
      `
      SELECT id
      FROM gyms
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );

    if (gymResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    // --------------------------------------------------
    // Update
    // --------------------------------------------------

    const result = await pool.query(
      `
      UPDATE gyms
      SET
        name = COALESCE($1, name),
        logo_url = CASE WHEN $2 = '' THEN NULL ELSE COALESCE($2, logo_url) END,
        email = COALESCE($3, email),
        phone = COALESCE($4, phone),
        city = COALESCE($5, city),
        state = COALESCE($6, state),
        country = COALESCE($7, country),
        billing_plan_id = COALESCE($8::uuid, billing_plan_id),
        is_active = COALESCE($9, is_active),
        is_suspended = COALESCE($10, is_suspended),
        suspended_reason = CASE
          WHEN $10 = true THEN COALESCE($11, suspended_reason)
          WHEN $10 = false THEN NULL
          ELSE suspended_reason
        END,
        suspended_at = CASE
          WHEN $10 = true AND COALESCE(is_suspended, false) = false THEN NOW()
          WHEN $10 = false THEN NULL
          ELSE suspended_at
        END,
        updated_at = NOW(),
        address = CASE WHEN $13 = '' THEN NULL ELSE COALESCE($13, address) END,
        pincode = CASE WHEN $14 = '' THEN NULL ELSE COALESCE($14, pincode) END
      WHERE id = $12
      RETURNING
        id,
        owner_id,
        name,
        logo_url,
        email,
        phone,
        address,
        city,
        state,
        country,
        pincode,
        billing_plan_id,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended,
        suspended_reason,
        suspended_at,
        created_at,
        updated_at
      `,
      [
        name ? name.trim() : null,
        logoUrl,
        email ? email.trim().toLowerCase() : null,
        phone,
        city,
        state,
        country,
        billingPlanId,
        isActive,
        nextIsSuspended,
        nextSuspendedReason === undefined ? null : nextSuspendedReason,
        id,
        typeof address === "string" ? address.trim() : null,
        typeof pincode === "string" ? pincode.trim() : null,
      ]
    );

    if (nextIsSuspended === true) {
      await pool.query(
        `UPDATE users SET refresh_token = NULL, updated_at = NOW() WHERE gym_id = $1`,
        [id]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Gym updated successfully",
      data: {
        gym: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// DELETE GYM
// ======================================================

// ======================================================
// DEPENDENCY VALIDATION HELPER
// ======================================================

const getGymDependencies = async (gymId, { activeOnly = false } = {}) => {
  const activeFilter = (alias) => (activeOnly ? ` AND ${alias}.is_active = true` : "");

  const [branchesRes, membersRes, staffRes, paymentsRes] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS count FROM branches b WHERE b.gym_id = $1${activeFilter("b")}`,
      [gymId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM members m
       JOIN branches b ON b.id = m.branch_id
       WHERE b.gym_id = $1${activeFilter("m")}`,
      [gymId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM staff s
       JOIN branches b ON b.id = s.branch_id
       WHERE b.gym_id = $1${activeFilter("s")}`,
      [gymId]
    ),
    activeOnly
      ? Promise.resolve({ rows: [{ count: 0 }] })
      : pool.query(
          `SELECT COUNT(*)::int AS count
           FROM payments p
           LEFT JOIN branches b ON b.id = p.branch_id
           WHERE COALESCE(p.gym_id, b.gym_id) = $1`,
          [gymId]
        ),
  ]);

  const dependencies = {
    branches: branchesRes.rows[0].count,
    members: membersRes.rows[0].count,
    staff: staffRes.rows[0].count,
    payments: paymentsRes.rows[0].count,
  };

  const nonZero = Object.entries(dependencies)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${count} ${key}`);

  return { dependencies, nonZero };
};

// ======================================================
// DELETE / DEACTIVATE GYM
// ======================================================

const deleteGym = async (req, res, next) => {
  try {
    const { id } = req.params;

    const existing = await pool.query(`SELECT id FROM gyms WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    const { dependencies, nonZero } = await getGymDependencies(id, { activeOnly: true });
    if (nonZero.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot deactivate gym with active dependent records: ${nonZero.join(", ")}`,
        data: { dependencies },
      });
    }

    // --------------------------------------------------
    // We use soft delete
    // --------------------------------------------------

    const result = await pool.query(
      `
      UPDATE gyms
      SET
        is_active = false,
        updated_at = NOW()
      WHERE id = $1
      RETURNING
        id,
        name,
        is_active
      `,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: "Gym deactivated successfully",
      data: {
        gym: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// HARD DELETE GYM
// ======================================================

const hardDeleteGym = async (req, res, next) => {
  try {
    const { id } = req.params;

    const existing = await pool.query(`SELECT id FROM gyms WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    const { dependencies, nonZero } = await getGymDependencies(id, { activeOnly: false });
    if (nonZero.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot permanently delete gym with dependent records: ${nonZero.join(", ")}`,
        data: { dependencies },
      });
    }

    await pool.query(
      `
      DELETE FROM gyms
      WHERE id = $1
      RETURNING id
      `,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: "Gym deleted permanently",
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET ALL BILLING PLANS
// ======================================================

const getBillingPlans = async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, name, price_monthly, price_yearly, max_gyms, max_branches, max_members, order_by FROM billing_plans ORDER BY COALESCE(order_by, 0) ASC, price_monthly ASC, created_at ASC`
    );
    return res.status(200).json({
      success: true,
      data: {
        billingPlans: result.rows,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// SUSPEND / UNSUSPEND GYM (System Admin Only)
// ======================================================

const toggleGymSuspension = async (req, res, next) => {
  try {
    if (req.user.role_name !== "system-admin") {
      return res.status(403).json({
        success: false,
        message: "Only System Admin can suspend or restore gym access",
      });
    }

    const { id } = req.params;
    const { isSuspended, reason } = req.body || {};

    const existing = await pool.query(
      `SELECT id, name, COALESCE(is_suspended, false) AS is_suspended FROM gyms WHERE id = $1 LIMIT 1`,
      [id]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Gym not found",
      });
    }

    const nextSuspended =
      typeof isSuspended === "boolean" ? isSuspended : !existing.rows[0].is_suspended;
    const cleanReason =
      nextSuspended && typeof reason === "string" && reason.trim() ? reason.trim() : null;

    const result = await pool.query(
      `
      UPDATE gyms
      SET
        is_suspended = $1,
        suspended_reason = CASE WHEN $1 = true THEN $2 ELSE NULL END,
        suspended_at = CASE WHEN $1 = true THEN NOW() ELSE NULL END,
        updated_at = NOW()
      WHERE id = $3
      RETURNING
        id,
        name,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended,
        suspended_reason,
        suspended_at
      `,
      [nextSuspended, cleanReason, id]
    );

    if (nextSuspended) {
      await pool.query(
        `UPDATE users SET refresh_token = NULL, updated_at = NOW() WHERE gym_id = $1`,
        [id]
      );
    }

    return res.status(200).json({
      success: true,
      message: nextSuspended
        ? "Gym access suspended successfully"
        : "Gym access restored successfully",
      data: {
        gym: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createGym,
  getGyms,
  getGymById,
  updateGym,
  toggleGymSuspension,
  deleteGym,
  hardDeleteGym,
  getBillingPlans,
};
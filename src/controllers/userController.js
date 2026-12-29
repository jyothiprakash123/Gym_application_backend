const pool = require("../config/db");
const bcrypt = require("bcryptjs");
const { validatePasswordStrength } = require("../utils/passwordPolicy");
const { buildCreatedAtWhereFragment } = require("../utils/dateUtils");
const notificationService = require("../services/notificationService");

// ======================================================
// GET ROLES
// ======================================================

const getRoles = async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, name, description FROM roles ORDER BY created_at ASC`
    );

    let allowedRoles = [];
    const roleName = req.user.role_name;

    if (roleName === "system-admin") {
      allowedRoles = ["system-admin", "super-admin", "admin", "trainer", "front-desk", "accountant"];
    } else if (roleName === "super-admin") {
      allowedRoles = ["super-admin", "admin", "trainer", "front-desk", "accountant"];
    } else if (roleName === "admin") {
      allowedRoles = ["admin", "trainer", "front-desk", "accountant"];
    } else {
      allowedRoles = [roleName];
    }

    const filteredRoles = result.rows.filter(r => allowedRoles.includes(r.name));

    return res.status(200).json({
      success: true,
      data: {
        roles: filteredRoles,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPDATE PROFILE
// ======================================================

const updateProfile = async (req, res, next) => {
  try {
    const { id } = req.user;
    const { fullName, email, phone, password } = req.body;

    let updateQuery = `
      UPDATE users
      SET
        full_name = COALESCE($1::text, full_name),
        email = COALESCE($2::text, email),
        phone = COALESCE($3::text, phone),
        updated_at = NOW()
    `;
    let queryParams = [
      fullName?.trim() || null,
      email?.trim().toLowerCase() || null,
      phone?.trim() || null,
    ];

    if (password && password.trim() !== "") {
      const passCheck = validatePasswordStrength(password);
      if (!passCheck.isValid) {
        return res.status(400).json({
          success: false,
          message: passCheck.error,
        });
      }
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password, salt);
      updateQuery += `, password_hash = $4::text`;
      queryParams.push(hashedPassword);
      updateQuery += ` WHERE id = $5::uuid RETURNING *`;
      queryParams.push(id);
    } else {
      updateQuery += ` WHERE id = $4::uuid RETURNING *`;
      queryParams.push(id);
    }

    const result = await pool.query(updateQuery, queryParams);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const updatedUser = result.rows[0];

    // Fetch role details for consistency
    const roleResult = await pool.query(
      `SELECT id, name FROM roles WHERE id = $1`,
      [updatedUser.role_id]
    );
    const roleObj = roleResult.rows[0] || null;

    // Return the updated user info without password hash
    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: {
        user: {
          id: updatedUser.id,
          fullName: updatedUser.full_name,
          email: updatedUser.email,
          phone: updatedUser.phone,
          role_id: updatedUser.role_id,
          role: roleObj ? { id: roleObj.id, name: roleObj.name } : null,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// GET ALL USERS (SYSTEM ADMIN)
// ======================================================

const getAllUsers = async (req, res, next) => {
  try {
    const roleName = req.user.role_name;
    let query = `SELECT u.id, u.email, u.full_name, u.phone, u.is_active, COALESCE(u.can_create_gym, false) AS can_create_gym, u.created_at, u.role_id, u.gym_id, u.branch_id, 
       r.name as role_name, r.description as role_description,
       g.name as gym_name, b.name as branch_name
       FROM users u 
       LEFT JOIN roles r ON u.role_id = r.id 
       LEFT JOIN gyms g ON u.gym_id = g.id
       LEFT JOIN branches b ON u.branch_id = b.id
       WHERE 1=1 `;
    let queryParams = [];

    if (roleName === "super-admin") {
      // Super Admin sees users in their gym
      query += ` AND u.gym_id = $1 AND r.name != 'system-admin' `;
      queryParams.push(req.user.gym_id);
    } else if (roleName === "admin") {
      // Admin sees users in their branch
      query += ` AND u.branch_id = $1 AND r.name NOT IN ('system-admin', 'super-admin') `;
      queryParams.push(req.user.branch_id);
    } else if (roleName === "system-admin") {
      // System admin sees all
    } else {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    query += buildCreatedAtWhereFragment("u.created_at", req.query, [queryParams], true);
    query += ` ORDER BY u.created_at DESC`;

    const result = await pool.query(query, queryParams);
    return res.status(200).json({
      success: true,
      data: {
        users: result.rows,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// CREATE USER (SYSTEM ADMIN)
// ======================================================

const createUser = async (req, res, next) => {
  try {
    const { fullName, email, phone, role_id, password, gym_id, branch_id, can_create_gym } = req.body;

    if (!fullName || !email || !role_id || !password) {
      return res.status(400).json({
        success: false,
        message: "Full name, email, role, and password are required",
      });
    }

    const cleanUUID = (val) => (val && typeof val === "string" && val.trim() !== "" ? val.trim() : null);
    const cleanedRoleId = cleanUUID(role_id);

    if (!cleanedRoleId) {
      return res.status(400).json({
        success: false,
        message: "Valid role is required",
      });
    }

    const roleResult = await pool.query(
      `SELECT id, name FROM roles WHERE id = $1::uuid LIMIT 1`,
      [cleanedRoleId]
    );

    if (roleResult.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Selected role does not exist",
      });
    }

    const targetRoleName = roleResult.rows[0].name?.toLowerCase();
    if (targetRoleName === "system-admin") {
      return res.status(403).json({
        success: false,
        message: "Creating a user with the System Admin role is not allowed",
      });
    }

    if (
      targetRoleName === "super-admin" &&
      req.user.role_name?.toLowerCase() === "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "Admins cannot create Super Admin users",
      });
    }

    const passCheck = validatePasswordStrength(password);
    if (!passCheck.isValid) {
      return res.status(400).json({
        success: false,
        message: passCheck.error,
      });
    }

    if (can_create_gym !== undefined && req.user.role_name?.toLowerCase() !== "system-admin") {
      return res.status(403).json({
        success: false,
        message: "Only System Admin can grant Gym Creation permission",
      });
    }

    const canCreateGymFlag =
      req.user.role_name?.toLowerCase() === "system-admin" && targetRoleName === "super-admin"
        ? Boolean(can_create_gym)
        : false;

    const existingUser = await pool.query(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      [email.trim().toLowerCase()]
    );

    if (existingUser.rows.length > 0) {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Set appropriate gym_id and branch_id based on creator's role
    let finalGymId = cleanUUID(gym_id);
    let finalBranchId = cleanUUID(branch_id);

    if (req.user.role_name === "super-admin") {
      finalGymId = req.user.gym_id; // inherit super-admin's gym
    } else if (req.user.role_name === "admin") {
      finalGymId = req.user.gym_id; // inherit admin's gym
      finalBranchId = req.user.branch_id; // inherit admin's branch
    }

    const result = await pool.query(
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
        email.trim().toLowerCase(),
        hashedPassword,
        fullName.trim(),
        phone?.trim() || null,
        cleanUUID(role_id),
        finalGymId,
        finalBranchId,
        canCreateGymFlag
      ]
    );

    const createdUser = result.rows[0];

    try {
      let gymName = "FlexAura";
      let branchName = "Main Branch";

      if (finalGymId) {
        const gRes = await pool.query(`SELECT name FROM gyms WHERE id = $1 LIMIT 1`, [finalGymId]);
        if (gRes.rows[0]?.name) gymName = gRes.rows[0].name;
      }
      if (finalBranchId) {
        const bRes = await pool.query(`SELECT name FROM branches WHERE id = $1 LIMIT 1`, [finalBranchId]);
        if (bRes.rows[0]?.name) branchName = bRes.rows[0].name;
      }

      await notificationService.sendGymOnboardingCredentials({
        gymId: finalGymId || null,
        email: createdUser.email,
        fullName: createdUser.full_name,
        gymName,
        branchName,
        temporaryPassword: password,
      });
    } catch (mailErr) {
      console.error("[createUser] Non-blocking email notification error:", mailErr.message);
    }

    return res.status(201).json({
      success: true,
      message: "User created successfully",
      data: {
        user: createdUser,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPDATE USER (SYSTEM ADMIN)
// ======================================================

const updateUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { fullName, email, phone, role_id, password, is_active, gym_id, branch_id, can_create_gym } = req.body;

    const cleanUUID = (val) => (val && typeof val === "string" && val.trim() !== "" ? val.trim() : null);

    const targetUserRes = await pool.query(
      `SELECT u.id, u.role_id, u.gym_id, u.branch_id, r.name AS role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE u.id = $1::uuid
       LIMIT 1`,
      [id]
    );

    if (targetUserRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const targetUser = targetUserRes.rows[0];
    const callerRole = req.user.role_name?.toLowerCase();

    if (callerRole !== "system-admin") {
      if (targetUser.gym_id !== req.user.gym_id) {
        return res.status(403).json({
          success: false,
          message: "Access denied: user belongs to a different gym",
        });
      }
      if (callerRole === "admin" && targetUser.branch_id !== req.user.branch_id) {
        return res.status(403).json({
          success: false,
          message: "Access denied: user belongs to a different branch",
        });
      }
    }

    if (
      targetUser.role_name?.toLowerCase() === "system-admin" &&
      callerRole !== "system-admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not allowed to modify a System Admin user",
      });
    }

    if (
      targetUser.role_name?.toLowerCase() === "super-admin" &&
      callerRole === "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not allowed to modify a Super Admin user",
      });
    }

    // Determine gym_id and branch_id to update based on role
    let finalGymId = gym_id !== undefined ? cleanUUID(gym_id) : undefined;
    let finalBranchId = branch_id !== undefined ? cleanUUID(branch_id) : undefined;

    if (req.user.role_name === "super-admin") {
      finalGymId = req.user.gym_id;
    } else if (req.user.role_name === "admin") {
      finalGymId = req.user.gym_id;
      finalBranchId = req.user.branch_id;
    }

    const updates = [];
    const queryParams = [];
    let paramIndex = 1;

    if (fullName !== undefined) {
      updates.push(`full_name = $${paramIndex++}::text`);
      queryParams.push(fullName?.trim() || null);
    }

    if (email !== undefined) {
      updates.push(`email = $${paramIndex++}::text`);
      queryParams.push(email?.trim().toLowerCase() || null);
    }

    if (phone !== undefined) {
      updates.push(`phone = $${paramIndex++}::text`);
      queryParams.push(phone?.trim() || null);
    }

    if (can_create_gym !== undefined && req.user.role_name?.toLowerCase() !== "system-admin") {
      return res.status(403).json({
        success: false,
        message: "Only System Admin can grant or revoke Gym Creation permission",
      });
    }

    let resolvedNewRoleName = targetUser.role_name?.toLowerCase();
    if (role_id !== undefined) {
      const cleanedRole = cleanUUID(role_id);
      if (cleanedRole) {
        const newRoleRes = await pool.query(
          `SELECT id, name FROM roles WHERE id = $1::uuid LIMIT 1`,
          [cleanedRole]
        );
        if (newRoleRes.rows.length === 0) {
          return res.status(400).json({
            success: false,
            message: "Selected role does not exist",
          });
        }
        const newRoleName = newRoleRes.rows[0].name?.toLowerCase();
        if (
          newRoleName === "system-admin" &&
          (req.user.role_name?.toLowerCase() !== "system-admin" ||
            targetUser.role_name?.toLowerCase() !== "system-admin")
        ) {
          return res.status(403).json({
            success: false,
            message: "Assigning the System Admin role is not allowed",
          });
        }
        resolvedNewRoleName = newRoleName;
        updates.push(`role_id = $${paramIndex++}::uuid`);
        queryParams.push(cleanedRole);
      }
    }

    if (can_create_gym !== undefined) {
      const effectiveCanCreateGym = resolvedNewRoleName === "super-admin" ? Boolean(can_create_gym) : false;
      updates.push(`can_create_gym = $${paramIndex++}::boolean`);
      queryParams.push(effectiveCanCreateGym);
    } else if (resolvedNewRoleName !== "super-admin") {
      updates.push(`can_create_gym = false`);
    }

    if (is_active !== undefined) {
      updates.push(`is_active = $${paramIndex++}::boolean`);
      queryParams.push(Boolean(is_active));
    }

    if (finalGymId !== undefined) {
      updates.push(`gym_id = $${paramIndex++}::uuid`);
      queryParams.push(finalGymId);
    }

    if (finalBranchId !== undefined) {
      updates.push(`branch_id = $${paramIndex++}::uuid`);
      queryParams.push(finalBranchId);
    }

    if (password && password.trim() !== "") {
      const passCheck = validatePasswordStrength(password);
      if (!passCheck.isValid) {
        return res.status(400).json({
          success: false,
          message: passCheck.error,
        });
      }
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password, salt);
      updates.push(`password_hash = $${paramIndex++}::text`);
      queryParams.push(hashedPassword);
    }

    updates.push(`updated_at = NOW()`);

    queryParams.push(id);
    const updateQuery = `
      UPDATE users
      SET ${updates.join(", ")}
      WHERE id = $${paramIndex}::uuid
      RETURNING id, full_name, email, phone, role_id, gym_id, branch_id, is_active, can_create_gym, created_at, updated_at
    `;

    const result = await pool.query(updateQuery, queryParams);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "User updated successfully",
      data: {
        user: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// DELETE USER (TENANT & ROLE SCOPED)
// ======================================================

const deleteUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    const callerRole = req.user.role_name?.toLowerCase();

    if (id === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot delete your own account",
      });
    }

    const targetRes = await pool.query(
      `SELECT u.id, u.gym_id, u.branch_id, r.name AS role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE u.id = $1::uuid
       LIMIT 1`,
      [id]
    );

    if (targetRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const targetUser = targetRes.rows[0];
    const targetRole = targetUser.role_name?.toLowerCase();

    if (targetRole === "system-admin") {
      return res.status(403).json({
        success: false,
        message: "System Admin accounts cannot be deleted",
      });
    }

    if (callerRole !== "system-admin") {
      if (targetUser.gym_id !== req.user.gym_id) {
        return res.status(403).json({
          success: false,
          message: "Access denied: user belongs to a different gym",
        });
      }
      if (callerRole === "admin") {
        if (targetRole === "super-admin") {
          return res.status(403).json({
            success: false,
            message: "You are not allowed to delete a Super Admin user",
          });
        }
        if (targetUser.branch_id !== req.user.branch_id) {
          return res.status(403).json({
            success: false,
            message: "Access denied: user belongs to a different branch",
          });
        }
      }
    }

    const result = await pool.query(
      `DELETE FROM users WHERE id = $1::uuid RETURNING id`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "User deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  updateProfile,
  getRoles,
  getAllUsers,
  createUser,
  updateUser,
  deleteUser,
};

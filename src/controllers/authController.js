const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const pool = require("../config/db");

const {
  generateAccessToken,
  generateRefreshToken,
} = require("../utils/token");

const {
  getRefreshCookieOptions,
  getAccessCookieOptions,
  getClearCookieOptions,
  getAccessCookieName,
  getRefreshCookieName,
} = require("../config/cookieConfig");

// ======================================================
// LOGIN
// ======================================================

const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    console.log("Login attempt received");

    // ----------------------------------------------
    // 1. Validate input
    // ----------------------------------------------

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    const normalizedEmail = email
      .trim()
      .toLowerCase();

    // ----------------------------------------------
    // 2. Find user
    // ----------------------------------------------

    const userQuery = `
      SELECT
        u.id,
        u.email,
        u.password_hash,
        u.full_name,
        u.phone,
        u.role_id,
        u.gym_id,
        u.branch_id,
        u.is_active,
        u.last_login,
        COALESCE(u.can_create_gym, false) AS can_create_gym,
        r.name AS role_name,
        g.name AS gym_name,
        g.logo_url AS gym_logo_url,
        g.is_active AS gym_is_active,
        COALESCE(g.is_suspended, false) AS gym_is_suspended,
        g.suspended_reason AS gym_suspended_reason,
        bp.name AS billing_plan_name,
        b.name AS branch_name
      FROM users u
      LEFT JOIN roles r
        ON r.id = u.role_id
      LEFT JOIN gyms g
        ON g.id = u.gym_id
      LEFT JOIN billing_plans bp
        ON bp.id = g.billing_plan_id
      LEFT JOIN branches b
        ON b.id = u.branch_id
      WHERE LOWER(u.email) = $1
      LIMIT 1
    `;

    const userResult = await pool.query(
      userQuery,
      [normalizedEmail]
    );

    if (userResult.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const user = userResult.rows[0];

    // ----------------------------------------------
    // 3. Check account
    // ----------------------------------------------

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    // Check linked staff active status
    const staffLoginCheck = await pool.query(
      "SELECT is_active FROM staff WHERE user_id = $1 LIMIT 1",
      [user.id]
    );
    if (staffLoginCheck.rows.length > 0 && !staffLoginCheck.rows[0].is_active) {
      return res.status(403).json({
        success: false,
        message: "Your staff account has been deactivated",
      });
    }

    if (user.role_name !== "system-admin") {
      if (user.gym_is_suspended) {
        return res.status(403).json({
          success: false,
          code: "GYM_SUSPENDED",
          message: user.gym_suspended_reason
            ? `Your gym account has been suspended (${user.gym_suspended_reason}). Please contact support.`
            : "Your gym account has been suspended. Please contact your system administrator.",
        });
      }

      if (user.gym_id && user.gym_is_active === false) {
        return res.status(403).json({
          success: false,
          code: "GYM_INACTIVE",
          message: "Your gym account is inactive. Please contact your system administrator.",
        });
      }
    }

    // ----------------------------------------------
    // 4. Verify password
    // ----------------------------------------------

    const passwordMatch = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!passwordMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    // ----------------------------------------------
    // 5. Get gym
    // ----------------------------------------------

    const gymQuery = `
      SELECT
        id,
        name,
        logo_url,
        email,
        phone,
        city,
        state,
        country,
        is_active,
        COALESCE(is_suspended, false) AS is_suspended
      FROM gyms
      WHERE owner_id = $1
      LIMIT 1
    `;

    const gymResult = await pool.query(
      gymQuery,
      [user.id]
    );

    const gym = gymResult.rows[0] || null;

    // ----------------------------------------------
    // 6. Generate tokens
    // ----------------------------------------------

    const accessToken =
      generateAccessToken(user);

    const refreshToken =
      generateRefreshToken(user);

    // ----------------------------------------------
    // 7. Store refresh token
    // ----------------------------------------------

    await pool.query(
      `
      UPDATE users
      SET
        refresh_token = $1,
        last_login = NOW(),
        updated_at = NOW()
      WHERE id = $2
      `,
      [
        refreshToken,
        user.id,
      ]
    );

    // ----------------------------------------------
    // 8. Set refresh cookie
    // ----------------------------------------------

    res.cookie(
      getRefreshCookieName(),
      refreshToken,
      getRefreshCookieOptions()
    );

    res.cookie(
      getAccessCookieName(),
      accessToken,
      getAccessCookieOptions()
    );

    // ----------------------------------------------
    // 9. Response
    // ----------------------------------------------

    return res.status(200).json({
      success: true,
      message: "Login successful",

      data: {
        accessToken,

        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
          phone: user.phone,
          gym_id: user.gym_id,
          gym_name: user.gym_name || null,
          gym_logo_url: user.gym_logo_url || null,
          billing_plan_name: user.billing_plan_name || null,
          branch_id: user.branch_id,
          branch_name: user.branch_name || null,

          role: {
            id: user.role_id,
            name: user.role_name,
          },
          role_name: user.role_name,
          roleName: user.role_name,
          can_create_gym: Boolean(user.can_create_gym),
        },

        gym,
      },
    });

  } catch (error) {
    next(error);
  }
};

// ======================================================
// REFRESH ACCESS TOKEN
// ======================================================

const refreshToken = async (req, res, next) => {
  try {
    const token =
      req.cookies?.[getRefreshCookieName()];

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Refresh token not found",
      });
    }

    // ----------------------------------------------
    // 1. Verify refresh token
    // ----------------------------------------------

    const decoded = jwt.verify(
      token,
      process.env.JWT_REFRESH_SECRET
    );

    // ----------------------------------------------
    // 2. Find user
    // ----------------------------------------------

    const userResult = await pool.query(
      `
      SELECT
        u.id,
        u.email,
        u.full_name,
        u.phone,
        u.role_id,
        u.gym_id,
        u.is_active,
        u.refresh_token,
        r.name AS role_name,
        g.is_active AS gym_is_active,
        COALESCE(g.is_suspended, false) AS gym_is_suspended,
        g.suspended_reason AS gym_suspended_reason
      FROM users u
      LEFT JOIN roles r
        ON r.id = u.role_id
      LEFT JOIN gyms g
        ON g.id = u.gym_id
      WHERE u.id = $1
      LIMIT 1
      `,
      [decoded.userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "User not found",
      });
    }

    const user = userResult.rows[0];

    // ----------------------------------------------
    // 3. Check account
    // ----------------------------------------------

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    // Check linked staff active status
    const staffLoginCheck = await pool.query(
      "SELECT is_active FROM staff WHERE user_id = $1 LIMIT 1",
      [user.id]
    );
    if (staffLoginCheck.rows.length > 0 && !staffLoginCheck.rows[0].is_active) {
      return res.status(403).json({
        success: false,
        message: "Your staff account has been deactivated",
      });
    }

    if (user.role_name !== "system-admin") {
      if (user.gym_is_suspended) {
        return res.status(403).json({
          success: false,
          code: "GYM_SUSPENDED",
          message: user.gym_suspended_reason
            ? `Your gym account has been suspended (${user.gym_suspended_reason}). Please contact support.`
            : "Your gym account has been suspended. Please contact your system administrator.",
        });
      }

      if (user.gym_id && user.gym_is_active === false) {
        return res.status(403).json({
          success: false,
          code: "GYM_INACTIVE",
          message: "Your gym account is inactive. Please contact your system administrator.",
        });
      }
    }

    // ----------------------------------------------
    // 4. Compare stored refresh token
    // ----------------------------------------------

    if (
      !user.refresh_token ||
      user.refresh_token !== token
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid refresh token",
      });
    }

    // ----------------------------------------------
    // 5. Generate new tokens
    // ----------------------------------------------

    const newAccessToken =
      generateAccessToken(user);

    const newRefreshToken =
      generateRefreshToken(user);

    // ----------------------------------------------
    // 6. Rotate refresh token
    // ----------------------------------------------

    await pool.query(
      `
      UPDATE users
      SET
        refresh_token = $1,
        updated_at = NOW()
      WHERE id = $2
      `,
      [
        newRefreshToken,
        user.id,
      ]
    );

    // ----------------------------------------------
    // 7. Set new cookie
    // ----------------------------------------------

    res.cookie(
      getRefreshCookieName(),
      newRefreshToken,
      getRefreshCookieOptions()
    );

    res.cookie(
      getAccessCookieName(),
      newAccessToken,
      getAccessCookieOptions()
    );

    return res.status(200).json({
      success: true,
      message: "Access token refreshed",

      data: {
        accessToken: newAccessToken,
      },
    });

  } catch (error) {

    if (
      error.name === "TokenExpiredError" ||
      error.name === "JsonWebTokenError"
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired refresh token",
      });
    }

    next(error);
  }
};

// ======================================================
// LOGOUT
// ======================================================

const logout = async (req, res, next) => {
  try {
    const token =
      req.cookies?.[getRefreshCookieName()];

    // ----------------------------------------------
    // Remove refresh token from database
    // ----------------------------------------------

    if (token) {
      await pool.query(
        `
        UPDATE users
        SET
          refresh_token = NULL,
          updated_at = NOW()
        WHERE refresh_token = $1
        `,
        [token]
      );
    }

    // ----------------------------------------------
    // Clear cookie
    // ----------------------------------------------

    res.clearCookie(
      getRefreshCookieName(),
      getClearCookieOptions()
    );

    res.clearCookie(
      getAccessCookieName(),
      getClearCookieOptions()
    );

    return res.status(200).json({
      success: true,
      message: "Logout successful",
    });

  } catch (error) {
    next(error);
  }
};

// ======================================================
// CURRENT USER
// ======================================================

const me = async (req, res) => {
  return res.status(200).json({
    success: true,

    data: {
      user: {
        id: req.user.id,
        email: req.user.email,
        fullName: req.user.full_name,
        phone: req.user.phone,
        gym_id: req.user.gym_id,
        gym_name: req.user.gym_name || null,
        gym_logo_url: req.user.gym_logo_url || null,
        billing_plan_name: req.user.billing_plan_name || null,
        branch_id: req.user.branch_id,
        branch_name: req.user.branch_name || null,

        role: {
          id: req.user.role_id,
          name: req.user.role_name,
        },
        role_name: req.user.role_name,
        roleName: req.user.role_name,
        can_create_gym: Boolean(req.user.can_create_gym),
      },
    },
  });
};

module.exports = {
  login,
  refreshToken,
  logout,
  me,
};
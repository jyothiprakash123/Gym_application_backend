const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const { getAccessCookieName } = require("../config/cookieConfig");

// ======================================================
// AUTHENTICATION MIDDLEWARE
// ======================================================

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const accessToken =
      req.cookies?.[getAccessCookieName()] ||
      (authHeader?.startsWith("Bearer ") ? authHeader.split(" ")[1] : null);

    if (!accessToken) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // ----------------------------------------------
    // 3. Verify token
    // ----------------------------------------------

    const decoded = jwt.verify(
      accessToken,
      process.env.JWT_ACCESS_SECRET
    );

    // ----------------------------------------------
    // 4. Get current user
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
        u.branch_id,
        u.is_active,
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
      WHERE u.id = $1
      LIMIT 1
      `,
      [decoded.userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "User no longer exists",
      });
    }

    const user = userResult.rows[0];

    // ----------------------------------------------
    // 5. Check account status
    // ----------------------------------------------

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    // Verify linked staff active status (blocks staff when inactive)
    const staffStatusCheck = await pool.query(
      "SELECT is_active FROM staff WHERE user_id = $1 LIMIT 1",
      [user.id]
    );
    if (staffStatusCheck.rows.length > 0 && !staffStatusCheck.rows[0].is_active) {
      return res.status(403).json({
        success: false,
        message: "Your staff account has been deactivated",
      });
    }

    // ----------------------------------------------
    // 6. Attach user and tenant context to request
    // ----------------------------------------------

    req.user = user;
    req.user.role = user.role_name;
    req.user.role_name = user.role_name;
    req.user.can_create_gym = Boolean(user.can_create_gym);

    // Non-system-admin accounts must belong to an active, non-suspended gym
    if (user.role_name !== "system-admin") {
      if (!user.gym_id) {
        return res.status(403).json({
          success: false,
          message: "Your account is not associated with any gym",
        });
      }

      if (user.gym_is_suspended) {
        return res.status(403).json({
          success: false,
          code: "GYM_SUSPENDED",
          message: user.gym_suspended_reason
            ? `Your gym account has been suspended (${user.gym_suspended_reason}). Please contact support.`
            : "Your gym account has been suspended. Please contact your system administrator.",
        });
      }

      if (user.gym_is_active === false) {
        return res.status(403).json({
          success: false,
          code: "GYM_INACTIVE",
          message: "Your gym account is inactive. Please contact your system administrator.",
        });
      }
    }

    const { resolveTenant } = require("./tenantMiddleware");
    req.tenant = resolveTenant(req);

    next();

  } catch (error) {

    if (error.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Access token expired",
      });
    }

    if (error.name === "JsonWebTokenError") {
      return res.status(401).json({
        success: false,
        message: "Invalid access token",
      });
    }

    next(error);
  }
};

module.exports = authenticate;
const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const { getMemberCookieName } = require("../config/cookieConfig");

/**
 * Authenticates gym members accessing the dedicated Member Portal.
 * Uses an isolated `member_access_token` cookie (optionally prefixed via COOKIE_PREFIX)
 * with `type === "member_portal"` so staff/admin tokens and member tokens cannot be mixed.
 */
const authenticateMember = async (req, res, next) => {
  try {
    let token = req.cookies?.[getMemberCookieName()];

    if (!token && req.headers.authorization?.startsWith("Bearer ")) {
      token = req.headers.authorization.split(" ")[1];
    }

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Member authentication required",
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
    if (!decoded || decoded.type !== "member_portal" || !decoded.memberId) {
      return res.status(401).json({
        success: false,
        message: "Invalid member session",
      });
    }

    const result = await pool.query(
      `
      SELECT
        m.id,
        m.branch_id,
        m.full_name,
        m.email,
        m.phone,
        m.date_of_birth,
        m.gender,
        m.address,
        m.profile_photo_url,
        m.emergency_contact_name,
        m.emergency_contact_phone,
        m.health_notes,
        m.join_date,
        m.is_active,
        b.name AS branch_name,
        b.phone AS branch_phone,
        b.address AS branch_address,
        b.gym_id,
        g.name AS gym_name,
        g.logo_url AS gym_logo_url,
        g.email AS gym_email,
        g.phone AS gym_phone,
        g.is_active AS gym_is_active,
        COALESCE(g.is_suspended, false) AS gym_is_suspended,
        g.suspended_reason AS gym_suspended_reason
      FROM members m
      JOIN branches b ON b.id = m.branch_id
      JOIN gyms g ON g.id = b.gym_id
      WHERE m.id = $1
      LIMIT 1
      `,
      [decoded.memberId]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Member account not found",
      });
    }

    const member = result.rows[0];
    if (!member.is_active) {
      return res.status(403).json({
        success: false,
        message: "Member account is inactive. Please contact your gym front desk.",
      });
    }

    if (member.gym_is_suspended) {
      return res.status(403).json({
        success: false,
        code: "GYM_SUSPENDED",
        message: "Your gym account has been suspended. Access is temporarily unavailable.",
      });
    }

    if (member.gym_is_active === false) {
      return res.status(403).json({
        success: false,
        code: "GYM_INACTIVE",
        message: "Your gym account is currently inactive.",
      });
    }

    req.member = member;
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Session expired. Please sign in again.",
      });
    }
    return res.status(401).json({
      success: false,
      message: "Invalid or expired member session",
    });
  }
};

module.exports = authenticateMember;

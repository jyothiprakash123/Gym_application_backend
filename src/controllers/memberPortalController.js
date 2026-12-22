const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const {
  getBaseCookieOptions,
  getMemberCookieName,
} = require("../config/cookieConfig");

const issueMemberSession = (res, member) => {
  const token = jwt.sign(
    {
      memberId: member.id,
      gymId: member.gym_id,
      branchId: member.branch_id,
      type: "member_portal",
    },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: "7d" }
  );

  res.cookie(getMemberCookieName(), token, {
    ...getBaseCookieOptions(),
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });

  return token;
};

/**
 * First-time portal activation:
 * Verifies BOTH registered email and 10-digit mobile phone before setting initial portal password.
 */
const activateMemberPortal = async (req, res, next) => {
  try {
    const rawEmail = (req.body.email || "").trim().toLowerCase();
    const cleanPhone = String(req.body.phone || "").replace(/\D/g, "").slice(-10);
    const password = String(req.body.password || "");

    if (!rawEmail || cleanPhone.length !== 10 || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Valid email, 10-digit mobile number, and password (min 6 characters) are required.",
      });
    }

    const memberRes = await pool.query(
      `
      SELECT m.*, b.gym_id, b.name AS branch_name, g.name AS gym_name, g.logo_url AS gym_logo_url,
             g.is_active AS gym_is_active, COALESCE(g.is_suspended, false) AS gym_is_suspended
      FROM members m
      JOIN branches b ON b.id = m.branch_id
      JOIN gyms g ON g.id = b.gym_id
      WHERE LOWER(m.email) = $1
        AND regexp_replace(COALESCE(m.phone, ''), '\\D', '', 'g') LIKE '%' || $2
      LIMIT 1
      `,
      [rawEmail, cleanPhone]
    );

    if (memberRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No matching active member found with that email and phone number.",
      });
    }

    const member = memberRes.rows[0];
    if (!member.is_active) {
      return res.status(403).json({
        success: false,
        message: "Your membership profile is inactive. Please contact your gym.",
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

    if (member.portal_password_hash) {
      return res.status(409).json({
        success: false,
        message: "Member portal account is already activated. Please sign in with your password.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await pool.query(
      `UPDATE members SET portal_password_hash = $1, portal_last_login = NOW(), updated_at = NOW() WHERE id = $2`,
      [passwordHash, member.id]
    );

    issueMemberSession(res, member);

    return res.status(200).json({
      success: true,
      message: "Member portal activated successfully",
      data: {
        member: {
          id: member.id,
          fullName: member.full_name,
          email: member.email,
          phone: member.phone,
          gymName: member.gym_name,
          gymLogoUrl: member.gym_logo_url || null,
          branchName: member.branch_name,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Member Portal Login (Email or 10-digit Phone + Password)
 */
const loginMemberPortal = async (req, res, next) => {
  try {
    const identifier = String(req.body.identifier || req.body.email || "").trim();
    const password = String(req.body.password || "");

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        message: "Email or mobile number and password are required.",
      });
    }

    const isEmail = identifier.includes("@");
    const cleanPhone = identifier.replace(/\D/g, "").slice(-10);

    const memberRes = isEmail
      ? await pool.query(
          `
          SELECT m.*, b.gym_id, b.name AS branch_name, g.name AS gym_name, g.logo_url AS gym_logo_url,
                 g.is_active AS gym_is_active, COALESCE(g.is_suspended, false) AS gym_is_suspended
          FROM members m
          JOIN branches b ON b.id = m.branch_id
          JOIN gyms g ON g.id = b.gym_id
          WHERE LOWER(m.email) = $1
          LIMIT 1
          `,
          [identifier.toLowerCase()]
        )
      : await pool.query(
          `
          SELECT m.*, b.gym_id, b.name AS branch_name, g.name AS gym_name, g.logo_url AS gym_logo_url,
                 g.is_active AS gym_is_active, COALESCE(g.is_suspended, false) AS gym_is_suspended
          FROM members m
          JOIN branches b ON b.id = m.branch_id
          JOIN gyms g ON g.id = b.gym_id
          WHERE $1 <> '' AND regexp_replace(COALESCE(m.phone, ''), '\\D', '', 'g') LIKE '%' || $1
          LIMIT 1
          `,
          [cleanPhone]
        );

    if (memberRes.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials.",
      });
    }

    const member = memberRes.rows[0];
    if (!member.is_active) {
      return res.status(403).json({
        success: false,
        message: "Your member account is inactive. Please contact your gym.",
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

    if (!member.portal_password_hash) {
      return res.status(403).json({
        success: false,
        message: "Portal access not activated yet. Please use 'Activate Account' first.",
      });
    }

    const isMatch = await bcrypt.compare(password, member.portal_password_hash);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials.",
      });
    }

    await pool.query(`UPDATE members SET portal_last_login = NOW() WHERE id = $1`, [member.id]);
    issueMemberSession(res, member);

    return res.status(200).json({
      success: true,
      message: "Signed in successfully",
      data: {
        member: {
          id: member.id,
          fullName: member.full_name,
          email: member.email,
          phone: member.phone,
          gymName: member.gym_name,
          gymLogoUrl: member.gym_logo_url || null,
          branchName: member.branch_name,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

const logoutMemberPortal = async (req, res) => {
  res.clearCookie(getMemberCookieName(), getBaseCookieOptions());
  return res.status(200).json({
    success: true,
    message: "Signed out successfully",
  });
};

const getMemberMe = async (req, res) => {
  return res.status(200).json({
    success: true,
    data: {
      member: req.member,
    },
  });
};

/**
 * Returns complete Member Portal overview:
 * profile, active/historical subscriptions, payments + invoices, attendance, and documents.
 */
const getMemberOverview = async (req, res, next) => {
  try {
    const memberId = req.member.id;

    const [membershipsRes, paymentsRes, attendanceRes, documentsRes] = await Promise.all([
      pool.query(
        `
        SELECT
          mm.id,
          mm.start_date,
          mm.end_date,
          mm.status,
          mm.freeze_start AS hold_start_date,
          mm.freeze_end AS hold_end_date,
          mm.created_at,
          mp.name AS plan_name,
          mp.duration_days,
          mp.price AS plan_price
        FROM member_memberships mm
        LEFT JOIN membership_plans mp ON mp.id = mm.plan_id
        WHERE mm.member_id = $1
        ORDER BY mm.end_date DESC, mm.created_at DESC
        `,
        [memberId]
      ),
      pool.query(
        `
        SELECT
          p.id,
          p.amount,
          p.taxable_amount,
          p.gst_rate,
          p.gst_type,
          p.cgst_amount,
          p.sgst_amount,
          p.igst_amount,
          p.total_tax,
          p.gstin,
          p.payment_mode,
          p.payment_ref,
          p.payment_date,
          p.status,
          p.notes,
          inv.id AS invoice_id,
          inv.invoice_number,
          inv.plan_name AS invoice_plan_name
        FROM payments p
        LEFT JOIN invoices inv ON inv.payment_id = p.id
        WHERE p.member_id = $1
        ORDER BY p.payment_date DESC, p.created_at DESC
        LIMIT 50
        `,
        [memberId]
      ),
      pool.query(
        `
        SELECT
          a.id,
          a.attendance_date,
          a.check_in AS check_in_time,
          a.check_out AS check_out_time,
          a.status,
          a.check_in_method AS method,
          b.name AS branch_name
        FROM attendance a
        LEFT JOIN branches b ON b.id = a.branch_id
        WHERE a.member_id = $1
        ORDER BY a.attendance_date DESC, a.check_in DESC
        LIMIT 60
        `,
        [memberId]
      ),
      pool.query(
        `
        SELECT id, doc_type, file_url, uploaded_at
        FROM member_documents
        WHERE member_id = $1
        ORDER BY uploaded_at DESC
        `,
        [memberId]
      ),
    ]);

    const memberships = membershipsRes.rows;
    const activeMembership =
      memberships.find((m) => m.status === "active" || m.status === "on_hold") ||
      memberships[0] ||
      null;

    return res.status(200).json({
      success: true,
      data: {
        profile: req.member,
        activeMembership,
        memberships,
        payments: paymentsRes.rows,
        attendance: attendanceRes.rows,
        documents: documentsRes.rows,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Allows the authenticated member to update safe profile fields only.
 */
const updateMemberProfile = async (req, res, next) => {
  try {
    const memberId = req.member.id;
    const {
      address,
      emergency_contact_name,
      emergency_contact_phone,
      health_notes,
    } = req.body;

    const cleanEmergencyPhone = emergency_contact_phone
      ? String(emergency_contact_phone).replace(/\D/g, "").slice(0, 15)
      : null;

    const result = await pool.query(
      `
      UPDATE members
      SET
        address = COALESCE($1, address),
        emergency_contact_name = COALESCE($2, emergency_contact_name),
        emergency_contact_phone = COALESCE($3, emergency_contact_phone),
        health_notes = COALESCE($4, health_notes),
        updated_at = NOW()
      WHERE id = $5
      RETURNING
        id, full_name, email, phone, date_of_birth, gender,
        address, emergency_contact_name, emergency_contact_phone, health_notes, join_date
      `,
      [
        address !== undefined ? String(address).trim() : null,
        emergency_contact_name !== undefined ? String(emergency_contact_name).trim() : null,
        cleanEmergencyPhone,
        health_notes !== undefined ? String(health_notes).trim() : null,
        memberId,
      ]
    );

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: {
        profile: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Verifies document ownership before returning document access details.
 */
const getMemberDocumentAccess = async (req, res, next) => {
  try {
    const { docId } = req.params;
    const memberId = req.member.id;

    const docRes = await pool.query(
      `SELECT id, member_id, doc_type, file_url, uploaded_at FROM member_documents WHERE id = $1 AND member_id = $2 LIMIT 1`,
      [docId, memberId]
    );

    if (docRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Document not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        document: docRes.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  activateMemberPortal,
  loginMemberPortal,
  logoutMemberPortal,
  getMemberMe,
  getMemberOverview,
  updateMemberProfile,
  getMemberDocumentAccess,
};

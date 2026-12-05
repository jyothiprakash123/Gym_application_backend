const pool = require("../config/db");
const { isValidGstin } = require("../utils/gstUtils");

// ======================================================
// GET SETTINGS
// ======================================================

const getSettings = async (req, res, next) => {
  try {
    const isSystemAdmin = req.user?.role_name === "system-admin";
    const gymId = isSystemAdmin ? (req.query.gymId || null) : (req.user?.gym_id || null);

    let query = `
      SELECT id, gym_id, key, value, updated_at
      FROM settings
    `;
    const params = [];

    if (gymId) {
      query += ` WHERE gym_id = $1`;
      params.push(gymId);
    } else {
      query += ` WHERE gym_id IS NULL`;
    }

    const result = await pool.query(query, params);

    return res.status(200).json({
      success: true,
      data: {
        settings: result.rows,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ======================================================
// UPSERT SETTING
// ======================================================

const upsertSetting = async (req, res, next) => {
  try {
    const userRole = req.user?.role_name;
    if (userRole !== "system-admin" && userRole !== "super-admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to modify settings",
      });
    }

    const { gymId, key, value } = req.body;
    const targetGymId = userRole === "system-admin" ? (gymId || null) : (req.user?.gym_id || null);

    if (!key) {
      return res.status(400).json({
        success: false,
        message: "Key is required",
      });
    }

    if (key === "gst_config") {
      const parsedVal = typeof value === "string" ? JSON.parse(value) : (value || {});
      if (!isValidGstin(parsedVal.gstin)) {
        return res.status(400).json({
          success: false,
          message: "Invalid GSTIN format. Expected 15-character Indian GSTIN (e.g. 33AABCF1234F1Z9).",
        });
      }
    }

    // Check if it exists
    let existQuery = `SELECT id FROM settings WHERE key = $1`;
    const existParams = [key];

    if (targetGymId) {
      existQuery += ` AND gym_id = $2`;
      existParams.push(targetGymId);
    } else {
      existQuery += ` AND gym_id IS NULL`;
    }

    const existResult = await pool.query(existQuery, existParams);

    let result;
    const serializedValue =
      value !== null && typeof value === "object" ? JSON.stringify(value) : value;

    if (existResult.rows.length > 0) {
      // Update
      const id = existResult.rows[0].id;
      result = await pool.query(
        `
        UPDATE settings
        SET value = $1, updated_at = NOW()
        WHERE id = $2
        RETURNING id, gym_id, key, value, updated_at
        `,
        [serializedValue, id]
      );
    } else {
      // Insert
      result = await pool.query(
        `
        INSERT INTO settings (gym_id, key, value)
        VALUES ($1, $2, $3)
        RETURNING id, gym_id, key, value, updated_at
        `,
        [targetGymId || null, key, serializedValue]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Setting updated successfully",
      data: {
        setting: result.rows[0],
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getSettings,
  upsertSetting,
};

const pool = require("../config/db");
const { appendCreatedAtDateFilter } = require("../utils/dateUtils");

exports.getAchievements = async (req, res) => {
  try {
    const { search = "", page = 1, limit = 10 } = req.query;
    const offset = (page - 1) * limit;

    let baseFrom = `
      FROM achievements a
      LEFT JOIN members m ON a.member_id = m.id
      LEFT JOIN branches b ON m.branch_id = b.id
      LEFT JOIN gyms g ON b.gym_id = g.id
    `;
    const conditions = [];
    const params = [];
    const countParams = [];

    if (req.user?.role_name !== "system-admin") {
      conditions.push(`b.gym_id = $${params.length + 1}`);
      params.push(req.user.gym_id);
      countParams.push(req.user.gym_id);
    }

    if (search) {
      conditions.push(`(a.title ILIKE $${params.length + 1} OR m.full_name ILIKE $${params.length + 1})`);
      params.push(`%${search}%`);
      countParams.push(`%${search}%`);
    }

    appendCreatedAtDateFilter(conditions, [params, countParams], "a.created_at", req.query);

    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

    let query = `
      SELECT a.*, m.full_name as member_name, b.name as branch_name, g.name as gym_name
      ${baseFrom}
      ${whereClause}
    `;
    let countQuery = `
      SELECT COUNT(*) 
      ${baseFrom}
      ${whereClause}
    `;

    query += ` ORDER BY a.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const [achievementsResult, countResult] = await Promise.all([
      pool.query(query, params),
      pool.query(countQuery, countParams)
    ]);

    const totalItems = parseInt(countResult.rows[0].count);

    res.status(200).json({
      status: "success",
      data: {
        achievements: achievementsResult.rows,
        pagination: {
          totalItems,
          totalPages: Math.ceil(totalItems / limit),
          currentPage: parseInt(page),
          limit: parseInt(limit)
        }
      }
    });
  } catch (error) {
    console.error("Fetch achievements error:", error);
    res.status(500).json({ status: "error", message: "Failed to fetch achievements" });
  }
};

exports.getAchievement = async (req, res) => {
  try {
    const { id } = req.params;
    const isSystemAdmin = req.user?.role_name === "system-admin";
    const result = isSystemAdmin
      ? await pool.query("SELECT * FROM achievements WHERE id = $1", [id])
      : await pool.query(
          `SELECT a.* FROM achievements a
           JOIN members m ON a.member_id = m.id
           JOIN branches b ON m.branch_id = b.id
           WHERE a.id = $1 AND b.gym_id = $2`,
          [id, req.user.gym_id]
        );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ status: "error", message: "Achievement not found" });
    }
    
    res.status(200).json({ status: "success", data: result.rows[0] });
  } catch (error) {
    console.error("Get achievement error:", error);
    res.status(500).json({ status: "error", message: "Failed to fetch achievement" });
  }
};

exports.createAchievement = async (req, res) => {
  try {
    const { member_id, title, description, date_earned, badge_icon } = req.body;

    if (req.user?.role_name !== "system-admin") {
      const memberCheck = await pool.query(
        `SELECT m.id FROM members m JOIN branches b ON m.branch_id = b.id WHERE m.id = $1 AND b.gym_id = $2`,
        [member_id, req.user.gym_id]
      );
      if (memberCheck.rows.length === 0) {
        return res.status(404).json({ status: "error", message: "Member not found in your gym" });
      }
    }
    
    const result = await pool.query(
      `INSERT INTO achievements (member_id, title, description, date_earned, badge_icon) 
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [member_id, title, description, date_earned, badge_icon]
    );

    res.status(201).json({ status: "success", data: result.rows[0] });
  } catch (error) {
    console.error("Create achievement error:", error);
    res.status(500).json({ status: "error", message: "Failed to create achievement" });
  }
};

exports.updateAchievement = async (req, res) => {
  try {
    const { id } = req.params;
    const { member_id, title, description, date_earned, badge_icon } = req.body;
    const isSystemAdmin = req.user?.role_name === "system-admin";

    if (!isSystemAdmin && member_id) {
      const memberCheck = await pool.query(
        `SELECT m.id FROM members m JOIN branches b ON m.branch_id = b.id WHERE m.id = $1 AND b.gym_id = $2`,
        [member_id, req.user.gym_id]
      );
      if (memberCheck.rows.length === 0) {
        return res.status(404).json({ status: "error", message: "Member not found in your gym" });
      }
    }

    const result = isSystemAdmin
      ? await pool.query(
          `UPDATE achievements 
           SET member_id = $1, title = $2, description = $3, date_earned = $4, badge_icon = $5
           WHERE id = $6 RETURNING *`,
          [member_id, title, description, date_earned, badge_icon, id]
        )
      : await pool.query(
          `UPDATE achievements a
           SET member_id = $1, title = $2, description = $3, date_earned = $4, badge_icon = $5
           FROM members m
           JOIN branches b ON m.branch_id = b.id
           WHERE a.id = $6 AND a.member_id = m.id AND b.gym_id = $7
           RETURNING a.*`,
          [member_id, title, description, date_earned, badge_icon, id, req.user.gym_id]
        );

    if (result.rows.length === 0) {
      return res.status(404).json({ status: "error", message: "Achievement not found" });
    }

    res.status(200).json({ status: "success", data: result.rows[0] });
  } catch (error) {
    console.error("Update achievement error:", error);
    res.status(500).json({ status: "error", message: "Failed to update achievement" });
  }
};

exports.deleteAchievement = async (req, res) => {
  try {
    const { id } = req.params;
    const isSystemAdmin = req.user?.role_name === "system-admin";
    const result = isSystemAdmin
      ? await pool.query("DELETE FROM achievements WHERE id = $1 RETURNING *", [id])
      : await pool.query(
          `DELETE FROM achievements a
           USING members m
           JOIN branches b ON m.branch_id = b.id
           WHERE a.id = $1 AND a.member_id = m.id AND b.gym_id = $2
           RETURNING a.*`,
          [id, req.user.gym_id]
        );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ status: "error", message: "Achievement not found" });
    }
    
    res.status(200).json({ status: "success", message: "Achievement deleted successfully" });
  } catch (error) {
    console.error("Delete achievement error:", error);
    res.status(500).json({ status: "error", message: "Failed to delete achievement" });
  }
};

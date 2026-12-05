const pool = require("../config/db");
const { appendCreatedAtDateFilter } = require("../utils/dateUtils");

const buildExpiringKeyFromNotif = (notif) => {
  if (!notif || notif.type !== "expiring_membership" || !notif.member_id) {
    return null;
  }
  const match = String(notif.body || "").match(/expires on (\d{2}\/\d{2}\/\d{4})/i);
  if (!match) return null;
  return `expiring:${notif.member_id}:${match[1]}`;
};

// Helper function to dynamically generate notifications for expiring members within 5 days
const generateExpiringNotifications = async (userId, gymId) => {
  try {
    // 1. Clear existing expiring_membership notifications for this user so relative days count is always fresh & dynamic
    await pool.query(
      `DELETE FROM notifications WHERE user_id = $1 AND type = 'expiring_membership'`,
      [userId]
    );

    // 2. Insert members whose active membership expires in the next 5 days (CURRENT_DATE to CURRENT_DATE + 5)
    // Preserve per-user read state from notification_reads via notification_key
    const query = `
      INSERT INTO notifications (id, gym_id, user_id, member_id, channel, status, type, title, body, created_at)
      SELECT 
        gen_random_uuid(),
        COALESCE(mm.gym_id, b.gym_id),
        $1,
        m.id,
        'in_app',
        CASE
          WHEN EXISTS (
            SELECT 1 FROM notification_reads nr
            WHERE nr.user_id = $1
              AND nr.is_read = 1
              AND nr.notification_key = ('expiring:' || m.id || ':' || to_char(mm.end_date, 'DD/MM/YYYY'))
          ) THEN 'read'
          ELSE 'unread'
        END,
        'expiring_membership',
        m.full_name,
        COALESCE(mp.name, 'Plan') || ' expires on ' || to_char(mm.end_date, 'DD/MM/YYYY') || 
          CASE 
            WHEN (mm.end_date - CURRENT_DATE) = 0 THEN ' (Expires today)'
            WHEN (mm.end_date - CURRENT_DATE) = 1 THEN ' (Expires tomorrow)'
            WHEN (mm.end_date - CURRENT_DATE) > 1 THEN ' (in ' || (mm.end_date - CURRENT_DATE) || ' days)'
            ELSE ''
          END,
        NOW()
      FROM member_memberships mm
      JOIN members m ON m.id = mm.member_id
      JOIN branches b ON b.id = m.branch_id
      LEFT JOIN membership_plans mp ON mp.id = mm.plan_id
      WHERE mm.status = 'active'
        AND m.is_active = true
        AND ($2::uuid IS NULL OR b.gym_id = $2::uuid OR mm.gym_id = $2::uuid)
        AND mm.end_date BETWEEN CURRENT_DATE AND (CURRENT_DATE + 5)
    `;
    await pool.query(query, [userId, gymId || null]);
  } catch (error) {
    console.error("Failed to generate expiring notifications", error);
  }
};

const fetchNotificationsForUser = async (userId, gymId, page = 1, limit = 10, queryObj = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, parseInt(limit, 10) || 10);
  const offset = (safePage - 1) * safeLimit;

  const conditions = [
    `(n.user_id = $1 OR n.type IN ('MEMBER_ADDED', 'SUBSCRIPTION_ADDED'))`,
    `($2::uuid IS NULL OR n.gym_id = $2::uuid OR n.gym_id IS NULL)`,
  ];
  const countParams = [userId, gymId];
  const dataParams = [userId, gymId];

  appendCreatedAtDateFilter(conditions, [countParams, dataParams], "n.created_at", queryObj);

  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total FROM notifications n ${whereClause}`,
    countParams
  );
  const totalItems = countResult.rows[0]?.total || 0;
  const totalPages = Math.ceil(totalItems / safeLimit) || 1;

  dataParams.push(safeLimit, offset);
  const result = await pool.query(
    `
    SELECT
      n.*,
      COALESCE(
        nr.is_read,
        CASE WHEN n.user_id = $1 AND n.status = 'read' THEN 1 ELSE 0 END
      )::int AS is_read,
      CASE
        WHEN COALESCE(nr.is_read, CASE WHEN n.user_id = $1 AND n.status = 'read' THEN 1 ELSE 0 END) = 1
        THEN 'read'
        ELSE 'unread'
      END AS status
    FROM notifications n
    LEFT JOIN notification_reads nr
      ON nr.user_id = $1
      AND (
        nr.notification_id = n.id
        OR (
          n.type = 'expiring_membership'
          AND nr.notification_key = (
            'expiring:' || n.member_id || ':' || substring(n.body FROM 'expires on ([0-9]{2}/[0-9]{2}/[0-9]{4})')
          )
        )
      )
    ${whereClause}
    ORDER BY n.created_at DESC
    LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `,
    dataParams
  );

  return {
    notifications: result.rows,
    pagination: {
      totalItems,
      totalPages,
      currentPage: safePage,
      limit: safeLimit,
    },
  };
};

const resolveNotificationGymId = (req) => {
  const isSystemAdmin = req.user?.role_name === "system-admin";
  if (isSystemAdmin) {
    const raw = req.query?.gymId || req.body?.gymId || null;
    return raw && raw !== "all" ? raw : null;
  }
  return req.user?.gym_id || null;
};

const getNotifications = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const gymId = resolveNotificationGymId(req);
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 100;

    if (req.user?.role_name !== "system-admin" && !gymId) {
      return res.status(403).json({
        success: false,
        message: "Access restricted: No gym associated with your account.",
      });
    }

    await generateExpiringNotifications(userId, gymId);
    const { notifications, pagination } = await fetchNotificationsForUser(userId, gymId, page, limit, req.query);

    res.status(200).json({
      success: true,
      data: {
        notifications,
        pagination,
      },
    });
  } catch (error) {
    next(error);
  }
};

const refreshNotifications = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const gymId = resolveNotificationGymId(req);
    const page = parseInt(req.query.page || req.body.page, 10) || 1;
    const limit = parseInt(req.query.limit || req.body.limit, 10) || 100;
    const dateFilterObj = { ...req.body, ...req.query };

    if (req.user?.role_name !== "system-admin" && !gymId) {
      return res.status(403).json({
        success: false,
        message: "Access restricted: No gym associated with your account.",
      });
    }

    await generateExpiringNotifications(userId, gymId);
    const { notifications, pagination } = await fetchNotificationsForUser(userId, gymId, page, limit, dateFilterObj);

    res.status(200).json({
      success: true,
      message: "Notifications refreshed successfully",
      data: {
        notifications,
        pagination,
      },
    });
  } catch (error) {
    next(error);
  }
};

const markAsRead = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const isSystemAdmin = req.user?.role_name === "system-admin";
    const userGymId = req.user?.gym_id || null;

    const notifRes = isSystemAdmin
      ? await pool.query(
          `
          SELECT *
          FROM notifications
          WHERE id = $1
            AND (user_id = $2 OR user_id IS NULL OR type IN ('MEMBER_ADDED', 'SUBSCRIPTION_ADDED'))
          LIMIT 1
          `,
          [id, userId]
        )
      : await pool.query(
          `
          SELECT *
          FROM notifications
          WHERE id = $1
            AND (user_id = $2 OR user_id IS NULL OR type IN ('MEMBER_ADDED', 'SUBSCRIPTION_ADDED'))
            AND ($3::uuid IS NULL OR gym_id = $3::uuid OR gym_id IS NULL)
          LIMIT 1
          `,
          [id, userId, userGymId]
        );

    if (notifRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }

    const notif = notifRes.rows[0];
    const notificationKey = buildExpiringKeyFromNotif(notif);

    if (notificationKey) {
      await pool.query(
        `DELETE FROM notification_reads WHERE user_id = $1 AND notification_key = $2 AND notification_id IS DISTINCT FROM $3`,
        [userId, notificationKey, id]
      );
    }

    await pool.query(
      `
      INSERT INTO notification_reads (notification_id, user_id, notification_key, is_read, read_at, updated_at)
      VALUES ($1, $2, $3, 1, NOW(), NOW())
      ON CONFLICT (notification_id, user_id)
      DO UPDATE SET
        is_read = 1,
        notification_key = COALESCE(EXCLUDED.notification_key, notification_reads.notification_key),
        read_at = NOW(),
        updated_at = NOW()
      `,
      [id, userId, notificationKey]
    );

    res.status(200).json({
      success: true,
      data: {
        notification: {
          ...notif,
          is_read: 1,
          status: "read",
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getNotifications,
  refreshNotifications,
  markAsRead,
};

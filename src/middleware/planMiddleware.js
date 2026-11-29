const pool = require("../config/db");
const { DEFAULT_PLAN_MODULES } = require("../config/modulesCatalog");

/**
 * Enforces subscription plan module entitlements on backend APIs.
 * Runs alongside role-based RBAC so BOTH plan entitlement and role permission must be satisfied.
 * System Admin is exempt so platform governance remains accessible.
 */
const requirePlanModule = (moduleKey) => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }

      if (req.user.role_name === "system-admin") {
        return next();
      }

      // 1. Global Module Management override (applies across ALL plans)
      const globalModRes = await pool.query(
        `SELECT is_enabled FROM gym_module_configs WHERE gym_id IS NULL AND module_id = $1 LIMIT 1`,
        [moduleKey]
      );
      if (globalModRes.rows.length > 0 && globalModRes.rows[0].is_enabled === false) {
        return res.status(403).json({
          success: false,
          code: "MODULE_GLOBALLY_DISABLED",
          message: `The ${moduleKey.replace(/_/g, " ")} module is currently deactivated by the System Admin.`,
        });
      }

      const gymId = req.user.gym_id;
      if (!gymId) {
        return next();
      }

      const result = await pool.query(
        `SELECT bp.name, bp.features
         FROM gyms g
         LEFT JOIN billing_plans bp ON bp.id = g.billing_plan_id
         WHERE g.id = $1
         LIMIT 1`,
        [gymId]
      );

      const row = result.rows[0];
      if (!row || !row.name) {
        return next();
      }

      let features = row.features;
      if (typeof features === "string") {
        try {
          features = JSON.parse(features);
        } catch {
          features = null;
        }
      }

      const permissions =
        features && typeof features === "object" && !Array.isArray(features) && features.permissions
          ? features.permissions
          : null;

      let isEnabled = true;
      if (permissions && permissions[moduleKey] !== undefined) {
        isEnabled = Boolean(permissions[moduleKey]);
      } else {
        const defaultList = DEFAULT_PLAN_MODULES[row.name] || DEFAULT_PLAN_MODULES.Growth;
        isEnabled = defaultList.includes(moduleKey);
      }

      if (!isEnabled) {
        return res.status(403).json({
          success: false,
          code: "PLAN_MODULE_DISABLED",
          message: `Your ${row.name} subscription plan does not include access to ${moduleKey.replace(/_/g, " ")}.`,
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
};

module.exports = {
  requirePlanModule,
  DEFAULT_PLAN_MODULES,
};

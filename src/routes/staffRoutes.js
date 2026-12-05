const express = require("express");
const router = express.Router();
const {
  createStaff,
  getStaff,
  getStaffById,
  updateStaff,
  deleteStaff,
  toggleStaffStatus,
  hardDeleteStaff,
} = require("../controllers/staffController");
const authMiddleware = require("../middleware/authMiddleware");
const checkRole = require("../middleware/roleMiddleware");
const { getAllowedRoles } = require("../config/rbacConfig");

// All routes require authentication
router.use(authMiddleware);

// Routes
router.post("/", checkRole(...getAllowedRoles("staff", "create")), createStaff);
router.get("/", checkRole(...getAllowedRoles("staff", "view")), getStaff);
router.get("/:id", checkRole(...getAllowedRoles("staff", "view")), getStaffById);
router.put("/:id", checkRole(...getAllowedRoles("staff", "edit")), updateStaff);
router.patch("/:id/toggle-status", checkRole(...getAllowedRoles("staff", "edit")), toggleStaffStatus);
router.put("/:id/toggle-status", checkRole(...getAllowedRoles("staff", "edit")), toggleStaffStatus);
router.delete("/:id", checkRole(...getAllowedRoles("staff", "delete")), deleteStaff);
router.delete("/:id/hard", checkRole("system-admin", "super-admin"), hardDeleteStaff);

module.exports = router;

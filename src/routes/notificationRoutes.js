const express = require("express");
const router = express.Router();
const notificationController = require("../controllers/notificationController");
const authenticate = require("../middleware/authMiddleware");
const { requirePlanModule } = require("../middleware/planMiddleware");

// All routes are protected
router.use(authenticate);
router.use(requirePlanModule("notifications"));

router.get("/", notificationController.getNotifications);
router.post("/refresh", notificationController.refreshNotifications);
router.put("/:id/read", notificationController.markAsRead);

module.exports = router;

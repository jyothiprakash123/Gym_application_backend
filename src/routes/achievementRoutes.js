const express = require("express");
const router = express.Router();
const achievementController = require("../controllers/achievementController");
const authMiddleware = require("../middleware/authMiddleware");
const { requirePermission } = require("../middleware/rbacMiddleware");

router.use(authMiddleware);

router.get("/", requirePermission("members", "view"), achievementController.getAchievements);
router.get("/:id", requirePermission("members", "view"), achievementController.getAchievement);
router.post("/", requirePermission("members", "create"), achievementController.createAchievement);
router.put("/:id", requirePermission("members", "edit"), achievementController.updateAchievement);
router.delete("/:id", requirePermission("members", "delete"), achievementController.deleteAchievement);

module.exports = router;

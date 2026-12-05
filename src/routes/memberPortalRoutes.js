const express = require("express");
const { authLimiter } = require("../middleware/rateLimiter");
const authenticateMember = require("../middleware/memberAuthMiddleware");
const {
  activateMemberPortal,
  loginMemberPortal,
  logoutMemberPortal,
  getMemberMe,
  getMemberOverview,
  updateMemberProfile,
  getMemberDocumentAccess,
} = require("../controllers/memberPortalController");

const router = express.Router();

// Member Portal Auth (isolated from staff/admin auth)
router.post("/auth/activate", authLimiter, activateMemberPortal);
router.post("/auth/login", authLimiter, loginMemberPortal);
router.post("/auth/logout", logoutMemberPortal);
router.get("/auth/me", authenticateMember, getMemberMe);

// Protected Member Portal Data & Profile Routes
router.get("/overview", authenticateMember, getMemberOverview);
router.put("/profile", authenticateMember, updateMemberProfile);
router.get("/documents/:docId/access", authenticateMember, getMemberDocumentAccess);

module.exports = router;

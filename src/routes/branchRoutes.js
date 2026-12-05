const express = require("express");

const {
  createBranch,
  getBranches,
  getBranchById,
  updateBranch,
  deleteBranch,
  hardDeleteBranch,
} = require("../controllers/branchController");

const authenticate = require("../middleware/authMiddleware");
const authorizeRoles = require("../middleware/roleMiddleware");
const { requirePermission } = require("../middleware/rbacMiddleware");

const router = express.Router();

// ======================================================
// CREATE
// ======================================================

router.post(
  "/",
  authenticate,
  authorizeRoles("system-admin", "super-admin"),
  createBranch
);

// ======================================================
// GET ALL
// ======================================================

// Enforce central RBAC (system-admin, super-admin, admin, front-desk, trainer, accountant)
// Row-level scoping in branchController restricts branch-bound staff to their own branch.
router.get(
  "/",
  authenticate,
  requirePermission("branches", "view"),
  getBranches
);

// ======================================================
// GET ONE
// ======================================================

router.get(
  "/:id",
  authenticate,
  requirePermission("branches", "view"),
  getBranchById
);

// ======================================================
// UPDATE
// ======================================================

router.put(
  "/:id",
  authenticate,
  requirePermission("branches", "edit"),
  updateBranch
);

// ======================================================
// DELETE / DEACTIVATE (Soft Delete)
// ======================================================

router.delete(
  "/:id",
  authenticate,
  requirePermission("branches", "delete"),
  deleteBranch
);

// ======================================================
// HARD DELETE
// ======================================================

router.delete(
  "/:id/hard",
  authenticate,
  authorizeRoles("system-admin", "super-admin"),
  hardDeleteBranch
);

module.exports = router;
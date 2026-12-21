"use strict";

const express = require("express");
const { EMPLOYEE_DEPARTMENTS } = require("../services/authService");

function createUserRouter({ database, requireAuth, requireRole }) {
  const router = express.Router();

  // Admin-only user inventory (never returns password_hash)
  router.get("/", requireAuth, requireRole(["admin"]), async (_req, res, next) => {
    try {
      const users = await database.listUsers();
      return res.status(200).json({ users });
    } catch (err) {
      return next(err);
    }
  });

  router.patch("/:userId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const userId = Number.parseInt(req.params.userId, 10);
      if (!Number.isInteger(userId) || userId < 1) {
        return res.status(400).json({ error: "Invalid user ID." });
      }

      const department = String((req.body && req.body.department) || "").trim().toLowerCase();
      if (!EMPLOYEE_DEPARTMENTS.has(department)) {
        return res.status(400).json({
          error: "Invalid department. Allowed: hr, sales, legal, finance, engineering, marketing, operations.",
        });
      }

      const targetUser = await database.findUserById(userId);
      if (!targetUser) {
        return res.status(404).json({ error: "User not found." });
      }

      const updated = await database.updateUserDepartment(userId, department);
      return res.status(200).json({ user: updated });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createUserRouter };

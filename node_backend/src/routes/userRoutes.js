"use strict";

const express = require("express");
const { AuthError } = require("../services/authService");
const { AUDIT_ACTIONS, diffFields } = require("../services/auditLog");

function createUserRouter({ authService, auditLog, database, requireAuth, requireRole }) {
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

  // Admin-only user creation
  router.post("/", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { name, email, password, role, department } = req.body || {};
      const user = await authService.createUserByAdmin({ name, email, password, role, department });
      await auditLog.record({
        action: AUDIT_ACTIONS.USER_CREATED,
        actor: req.user,
        target: user.email,
        details: { role: user.role, department: user.department },
        ip: req.ip,
      });
      return res.status(201).json({ user });
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin-only edit: email, optional password reset, and/or department reassignment
  router.patch("/:userId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const userId = Number.parseInt(req.params.userId, 10);
      if (!Number.isInteger(userId) || userId < 1) {
        return res.status(400).json({ error: "Invalid user ID." });
      }

      const body = req.body || {};
      const result = await authService.updateUserByAdmin(
        userId,
        {
          name: body.name,
          email: body.email,
          password: body.password,
          department: body.department,
        },
        req.user.id
      );

      const changes = diffFields(result.previous, result.user, ["name", "email", "department"]);
      if (result.passwordChanged || Object.keys(changes).length > 0) {
        await auditLog.record({
          action: AUDIT_ACTIONS.USER_UPDATED,
          actor: req.user,
          target: result.previous.email,
          details: { changes, password_reset: result.passwordChanged },
          ip: req.ip,
        });
      }

      return res.status(200).json({
        user: result.user,
        reauth_required: result.reauthRequired,
      });
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  return router;
}

module.exports = { createUserRouter };

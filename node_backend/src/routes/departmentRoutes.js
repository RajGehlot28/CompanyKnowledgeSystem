"use strict";

const express = require("express");
const { AuthError, normalizeDepartmentInput } = require("../services/authService");

function createDepartmentRouter({ authService, config, database, requireAuth, requireRole }) {
  const router = express.Router();

  // Public callers only receive safe department labels for Employee Sign Up.
  // Admin callers also receive user/document counts and timestamps.
  router.get("/", async (req, res, next) => {
    try {
      const token = req.cookies ? req.cookies[config.sessionCookieName] : null;
      const caller = token ? await authService.resolveAuthenticatedUser(token) : null;
      const isAdmin = Boolean(caller && caller.role === "admin");
      const rawDepartments = await database.listDepartments();
      const departments = isAdmin
        ? rawDepartments
        : rawDepartments.map(({ name, display_name, is_document_only }) => ({
            name,
            display_name,
            is_document_only,
          }));
      return res.status(200).json({ departments });
    } catch (err) {
      return next(err);
    }
  });

  // Admin-only department creation (immediately usable in Users, Sign Up, Uploads, and ACLs)
  router.post("/", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { name, displayName } = normalizeDepartmentInput(req.body && req.body.name);
      const exists = await database.hasDepartment(name, { allowDocumentOnly: true });
      if (exists) {
        return res.status(409).json({ error: `Department '${displayName}' already exists.` });
      }

      const created = await database.createDepartment(name, displayName, false);
      return res.status(201).json({ department: created });
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      if (err && err.code === "23505") {
        return res.status(409).json({ error: "That department already exists." });
      }
      return next(err);
    }
  });

  return router;
}

module.exports = { createDepartmentRouter };

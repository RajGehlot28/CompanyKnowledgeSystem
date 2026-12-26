"use strict";

const express = require("express");
const { AUDIT_ACTIONS } = require("../services/auditLog");

const VALID_ACTIONS = new Set(Object.values(AUDIT_ACTIONS));
const MAX_DAYS = 3650;

function createAuditRouter({ database, requireAuth, requireRole }) {
  const router = express.Router();

  // Read only on purpose: there is no route to change or delete an entry
  router.get("/", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { days: rawDays = "", action = "", search = "", before = "" } = req.query;
      if (![rawDays, action, search, before].every((value) => typeof value === "string")) {
        return res.status(400).json({ error: "Invalid filter." });
      }

      // No days means the whole log
      const days = rawDays ? Number(rawDays) : null;
      if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) {
        return res.status(400).json({ error: `Days must be between 1 and ${MAX_DAYS}.` });
      }
      if (action && !VALID_ACTIONS.has(action)) {
        return res.status(400).json({ error: "Invalid action." });
      }
      if (search.length > 100) {
        return res.status(400).json({ error: "Search query is too long." });
      }
      if (before && !/^\d{1,18}$/.test(before)) {
        return res.status(400).json({ error: "Invalid page position." });
      }

      const result = await database.listAuditLog({
        days,
        action: action || null,
        search: search.trim() || null,
        beforeId: before || null,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createAuditRouter };

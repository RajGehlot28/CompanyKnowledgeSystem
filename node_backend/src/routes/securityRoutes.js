"use strict";

const express = require("express");
const { EVENT_TYPES } = require("../services/securityEvents");

const VALID_TYPES = new Set(Object.values(EVENT_TYPES));
const MAX_DAYS = 90;

function createSecurityRouter({ database, requireAuth, requireRole }) {
  const router = express.Router();

  router.get("/events", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { days: rawDays = "30", type = "", search = "", before = "" } = req.query;
      if (![rawDays, type, search, before].every((value) => typeof value === "string")) {
        return res.status(400).json({ error: "Invalid filter." });
      }

      const days = Number(rawDays);
      if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
        return res.status(400).json({ error: `Days must be between 1 and ${MAX_DAYS}.` });
      }
      if (type && !VALID_TYPES.has(type)) {
        return res.status(400).json({ error: "Invalid event type." });
      }
      if (search.length > 100) {
        return res.status(400).json({ error: "Search query is too long." });
      }
      if (before && !/^\d{1,18}$/.test(before)) {
        return res.status(400).json({ error: "Invalid page position." });
      }

      const report = await database.getSecurityReport({
        days,
        type: type || null,
        search: search.trim() || null,
        beforeId: before || null,
      });
      return res.status(200).json(report);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createSecurityRouter };

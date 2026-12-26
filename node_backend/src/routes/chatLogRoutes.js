"use strict";

const express = require("express");
const { DEPT_SLUG_RE } = require("../services/authService");
const { DEMO_EMAILS } = require("../demo/demoData");
const { AUDIT_ACTIONS } = require("../services/auditLog");

function parseOptionalIsoDate(raw, label) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: null };
  }
  const str = String(raw).trim();
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) {
    return { error: `Invalid '${label}' date/time filter.` };
  }
  return { value: new Date(ms).toISOString(), ms };
}

function createChatLogRouter({ auditLog, database, requireAuth, requireRole }) {
  const router = express.Router();

  // Admin-only employee directory with chat message counts and optional department/email filters
  router.get("/employees", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const rawDept = typeof req.query.department === "string" ? req.query.department.trim().toLowerCase() : "";
      let department = null;
      if (rawDept && rawDept !== "all") {
        if (!DEPT_SLUG_RE.test(rawDept)) {
          return res.status(400).json({ error: "Invalid department filter." });
        }
        department = rawDept;
      }

      const rawSearch = typeof req.query.search === "string" ? req.query.search.trim() : "";
      if (rawSearch.length > 100) {
        return res.status(400).json({ error: "Search query is too long." });
      }
      const search = rawSearch || null;

      const employees = await database.listChatEmployees({ department, search });
      // Visitors of the public demo must not read each other's questions
      return res.status(200).json({
        employees: employees.filter((employee) => !DEMO_EMAILS.has(employee.email)),
      });
    } catch (err) {
      return next(err);
    }
  });

  // Admin-only full chat history for one employee with optional from/to date-time filtering
  router.get("/users/:userId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const userId = Number.parseInt(String(req.params.userId || ""), 10);
      if (!Number.isInteger(userId) || userId < 1) {
        return res.status(400).json({ error: "Invalid user ID." });
      }

      const fromParsed = parseOptionalIsoDate(req.query.from, "from");
      if (fromParsed.error) {
        return res.status(400).json({ error: fromParsed.error });
      }
      const toParsed = parseOptionalIsoDate(req.query.to, "to");
      if (toParsed.error) {
        return res.status(400).json({ error: toParsed.error });
      }
      if (fromParsed.value && toParsed.value && fromParsed.ms > toParsed.ms) {
        return res.status(400).json({ error: "'From' date/time must be earlier than 'To' date/time." });
      }

      const user = await database.findUserById(userId);
      if (!user || DEMO_EMAILS.has(user.email)) {
        return res.status(404).json({ error: "User not found." });
      }

      const { messages, truncated } = await database.listUserChatMessages(userId, {
        from: fromParsed.value,
        to: toParsed.value,
      });
      await auditLog.record({
        action: AUDIT_ACTIONS.CHATS_VIEWED,
        actor: req.user,
        target: user.email,
        details: { from: fromParsed.value, to: toParsed.value },
        ip: req.ip,
      });
      return res.status(200).json({
        user,
        messages,
        total: messages.length,
        truncated,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createChatLogRouter };

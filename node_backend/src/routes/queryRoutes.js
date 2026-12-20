"use strict";

const express = require("express");

function createQueryRouter({ authService, ragClient, requireAuth }) {
  const router = express.Router();

  router.post("/ask", requireAuth, async (req, res, next) => {
    try {
      const rawQuestion = req.body ? req.body.question : "";
      if (typeof rawQuestion !== "string") {
        return res.status(400).json({ error: "Question must be a text string." });
      }

      const question = rawQuestion.trim();
      if (!question) {
        return res.status(400).json({ error: "Question cannot be empty." });
      }
      if (question.length > 2000) {
        return res.status(400).json({ error: "Question exceeds the 2000 character limit." });
      }

      // step-1: fetch authoritative role, department, and ACL tags from PostgreSQL
      // (client-supplied role, department, allowed_roles, and user_id are ignored)
      const context = await authService.getAuthoritativeContext(req.user.id);
      if (!context) {
        return res.status(401).json({ error: "Authentication required." });
      }

      // step-2: forward independent stateless question + verified ACL tags to Python RAG
      const result = await ragClient.askQuestion(
        question,
        context.role,
        context.allowed_roles
      );
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createQueryRouter };

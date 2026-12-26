"use strict";

const crypto = require("crypto");
const express = require("express");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function summarizeCitations(citations) {
  if (!Array.isArray(citations)) return [];
  return citations.map((c) => ({
    document_id: c.document_id || "",
    filename: c.filename || "",
    department: c.department || "",
    pages: Array.isArray(c.pages) ? c.pages : [],
    score: typeof c.score === "number" ? c.score : 0,
  }));
}

function createQueryRouter({ authService, database, ragClient, config, requireAuth }) {
  const router = express.Router();
  const historyWindow = (config && config.chatHistoryWindow) || 10;
  const idleHours = (config && config.chatIdleHours) || 2;

  router.post("/chat/new", requireAuth, (_req, res) => {
    return res.status(200).json({ conversation_id: crypto.randomUUID() });
  });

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

      // step-2: validate conversation ownership and load bounded short-term history (last 10 msgs)
      const rawConvId = req.body ? req.body.conversation_id : undefined;
      let conversationId = crypto.randomUUID();
      let history = [];
      let historyReset = false;

      if (typeof rawConvId === "string" && UUID_RE.test(rawConvId.trim())) {
        const candidateId = rawConvId.trim().toLowerCase();
        const ownerId = await database.getConversationOwner(candidateId);

        if (ownerId !== null && ownerId !== req.user.id) {
          return res.status(403).json({ error: "Access denied for this conversation." });
        }

        if (ownerId === req.user.id) {
          const recent = await database.getRecentMessages(
            req.user.id,
            candidateId,
            historyWindow,
            idleHours
          );
          if (recent.expired) {
            // Rotate to a fresh conversation_id; archived rows stay permanently in chat_history
            conversationId = crypto.randomUUID();
            history = [];
            historyReset = true;
          } else {
            conversationId = candidateId;
            history = recent.messages;
          }
        } else {
          conversationId = candidateId;
        }
      }

      // step-3: forward question + short-term window + verified ACL tags + session trace IDs
      const result = await ragClient.askQuestion(
        question,
        context.role,
        context.allowed_roles,
        history,
        { conversationId, userId: String(req.user.id) }
      );

      // step-4: archive both Q and A rows permanently (parent_id links assistant -> exact user row)
      const userRow = await database.appendChatMessage({
        userId: req.user.id,
        conversationId,
        parentId: null,
        role: "user",
        content: question,
      });
      await database.appendChatMessage({
        userId: req.user.id,
        conversationId,
        parentId: userRow ? userRow.id : null,
        role: "assistant",
        content: String(result.answer || ""),
        insufficientContext: Boolean(result.insufficient_context),
        sources: summarizeCitations(result.citations),
      });

      return res.status(200).json({
        ...result,
        conversation_id: conversationId,
        history_reset: historyReset,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createQueryRouter };

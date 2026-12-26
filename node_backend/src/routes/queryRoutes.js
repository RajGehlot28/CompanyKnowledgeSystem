"use strict";

const crypto = require("crypto");
const express = require("express");
const { createUserLimiter, secondsUntilUtcMidnight } = require("../middleware/rateLimits");
const logger = require("../logger");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The RAG service rejects history messages longer than this
const MAX_HISTORY_MESSAGE_CHARS = 4000;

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

function createQueryRouter({
  authService,
  database,
  ragClient,
  config,
  securityEvents,
  requireAuth,
}) {
  const router = express.Router();
  const historyWindow = (config && config.chatHistoryWindow) || 10;
  const idleHours = (config && config.chatIdleHours) || 2;

  const askLimiter = createUserLimiter({
    windowMs: 60 * 1000,
    max: config.askPerMinute,
    message: "You're asking questions too quickly. Please wait a minute and try again.",
    perVisitor: config.demoMode,
  });
  const askLimiters = [askLimiter];
  if (config.demoMode) {
    askLimiters.push(
      createUserLimiter({
        windowMs: 60 * 60 * 1000,
        max: config.demoAsksPerHour,
        message: "You've reached the hourly question limit of this demo. Please try again later.",
        perVisitor: true,
      })
    );
  }

  function sendDailyLimit(res, what) {
    const retryAfter = secondsUntilUtcMidnight();
    const hours = Math.ceil(retryAfter / 3600);
    res.set("Retry-After", String(retryAfter));
    return res.status(429).json({
      error: `${what} It resets in about ${hours} hour${hours === 1 ? "" : "s"}.`,
    });
  }

  router.post("/chat/new", requireAuth, (_req, res) => {
    return res.status(200).json({ conversation_id: crypto.randomUUID() });
  });

  router.post("/ask", requireAuth, askLimiters, async (req, res, next) => {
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

      // Role and ACL tags always come from the database, never from the request body
      const context = await authService.getAuthoritativeContext(req.user.id);
      if (!context) {
        return res.status(401).json({ error: "Authentication required." });
      }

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
            // Keep the new conversationId; the old messages stay archived in chat_history
            historyReset = true;
          } else {
            conversationId = candidateId;
            history = recent.messages.map((msg) => ({
              ...msg,
              content: msg.content.slice(0, MAX_HISTORY_MESSAGE_CHARS),
            }));
          }
        } else {
          conversationId = candidateId;
        }
      }

      const withinDailyLimit = await database.claimDailyQuestion(
        req.user.id,
        config.askPerDay,
        config.askTokensPerDay
      );
      if (!withinDailyLimit) {
        return sendDailyLimit(res, "You've reached today's question limit.");
      }

      const usedToday = await database.claimTotalQuestion(config.askTotalPerDay);
      if (usedToday === null) {
        return sendDailyLimit(res, "The assistant has answered as many questions as it can today.");
      }
      if (usedToday === Math.ceil(config.askTotalPerDay * 0.8)) {
        securityEvents.warnAboutTotalLimit(usedToday, config.askTotalPerDay);
      }

      const {
        total_tokens: totalTokens,
        guardrail_events: guardrailEvents = [],
        ...result
      } = await ragClient.askQuestion(
        question,
        context.role,
        context.allowed_roles,
        history,
        { conversationId, userId: String(req.user.id) }
      );

      for (const event of guardrailEvents) {
        securityEvents.record({ ...event, user: context, excerpt: question });
      }

      if (totalTokens > 0) {
        try {
          await database.addDailyTokens(req.user.id, totalTokens);
        } catch (err) {
          // The answer is already paid for, so still return it
          logger.error(`Could not record token usage: ${err.message}`);
        }
      }

      // parentId links the answer to the question it replied to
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

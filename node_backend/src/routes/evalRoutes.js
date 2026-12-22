"use strict";

const express = require("express");

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;

function createEvalRouter({ authService, ragClient, requireAuth, requireRole }) {
  const router = express.Router();

  router.use(requireAuth, requireRole(["admin"]));

  router.get("/runs", async (req, res, next) => {
    try {
      const role = await authService.getAuthoritativeRole(req.user.id);
      const data = await ragClient.listEvalRuns(role);
      return res.status(200).json(data);
    } catch (err) {
      return next(err);
    }
  });

  router.get("/runs/:runId", async (req, res, next) => {
    try {
      const { runId } = req.params;
      if (!RUN_ID_RE.test(runId)) {
        return res.status(400).json({ error: "Invalid run ID." });
      }
      const role = await authService.getAuthoritativeRole(req.user.id);
      const data = await ragClient.getEvalRun(runId, role);
      return res.status(200).json(data);
    } catch (err) {
      return next(err);
    }
  });

  router.post("/runs/:runId/run-item", async (req, res, next) => {
    try {
      const { runId } = req.params;
      const itemId = String((req.body && req.body.item_id) || "").trim();
      if (!RUN_ID_RE.test(runId) || !ITEM_ID_RE.test(itemId)) {
        return res.status(400).json({ error: "Invalid run ID or item ID." });
      }
      const role = await authService.getAuthoritativeRole(req.user.id);
      const data = await ragClient.runEvalItem(runId, itemId, role);
      return res.status(200).json(data);
    } catch (err) {
      return next(err);
    }
  });

  router.patch("/runs/:runId/items/:itemId", async (req, res, next) => {
    try {
      const { runId, itemId } = req.params;
      if (!RUN_ID_RE.test(runId) || !ITEM_ID_RE.test(itemId)) {
        return res.status(400).json({ error: "Invalid run ID or item ID." });
      }
      const rawScore = req.body ? req.body.human_score : undefined;
      if (rawScore !== null && rawScore !== undefined) {
        const numeric = Number(rawScore);
        if (![0, 0.5, 1].includes(numeric)) {
          return res.status(400).json({ error: "human_score must be 0, 0.5, 1, or null." });
        }
      }
      const humanNote = String((req.body && req.body.human_note) || "").slice(0, 500);
      const role = await authService.getAuthoritativeRole(req.user.id);
      const data = await ragClient.remarkEvalItem(
        runId,
        itemId,
        { human_score: rawScore === undefined ? null : rawScore, human_note: humanNote },
        role
      );
      return res.status(200).json(data);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createEvalRouter };

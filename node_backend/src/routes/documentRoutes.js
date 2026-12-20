"use strict";

const path = require("path");
const express = require("express");
const multer = require("multer");

const ALLOWED_EXTENSIONS = new Set([".pdf", ".docx", ".txt"]);
const DOC_ID_RE = /^[A-Za-z0-9-]{1,100}$/;
const VALID_ACCESS_LEVELS = new Set(["all", "admin_only"]);

function createDocumentRouter({ authService, ragClient, config, requireAuth, requireRole }) {
  const router = express.Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.maxFileSizeBytes,
      files: config.maxFilesPerUpload,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        const error = new Error("Unsupported file type. Only PDF, DOCX, and TXT files are allowed.");
        error.statusCode = 400;
        return cb(error, false);
      }
      return cb(null, true);
    },
  });

  router.get("/", requireAuth, async (req, res, next) => {
    try {
      // Look up current role from PostgreSQL using authenticated user_id
      const role = await authService.getAuthoritativeRole(req.user.id);
      if (!role) {
        return res.status(401).json({ error: "Authentication required." });
      }
      const data = await ragClient.listDocuments(role);
      return res.status(200).json(data);
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    "/",
    requireAuth,
    requireRole(["admin"]),
    upload.array("files", config.maxFilesPerUpload),
    async (req, res, next) => {
      try {
        const files = req.files || [];
        if (files.length === 0) {
          return res.status(400).json({ error: "Please select at least one file to upload." });
        }

        const rawAccessLevel = String((req.body && req.body.access_level) || "all")
          .trim()
          .toLowerCase();
        if (!VALID_ACCESS_LEVELS.has(rawAccessLevel)) {
          return res.status(400).json({ error: "Invalid access level. Use 'all' or 'admin_only'." });
        }

        const role = await authService.getAuthoritativeRole(req.user.id);
        const result = await ragClient.uploadDocuments(files, rawAccessLevel, role);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.delete("/:documentId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { documentId } = req.params;
      if (!DOC_ID_RE.test(documentId)) {
        return res.status(400).json({ error: "Invalid document ID." });
      }
      const role = await authService.getAuthoritativeRole(req.user.id);
      const result = await ragClient.deleteDocument(documentId, role);
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createDocumentRouter };

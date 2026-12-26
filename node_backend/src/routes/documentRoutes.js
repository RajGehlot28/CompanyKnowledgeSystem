"use strict";

const path = require("path");
const express = require("express");
const multer = require("multer");
const { createUserLimiter } = require("../middleware/rateLimits");
const { DEPT_SLUG_RE, RESERVED_DEPARTMENTS } = require("../services/authService");

const ALLOWED_EXTENSIONS = new Set([".pdf", ".docx", ".txt"]);
const DOC_ID_RE = /^[A-Za-z0-9-]{1,100}$/;

async function parseAllowedRoles(raw, database) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return ["admin"];
    }
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) return null;
        list = parsed;
      } catch {
        return null;
      }
    } else {
      list = trimmed.split(",");
    }
  } else {
    return ["admin"];
  }

  // Admin always retains access to every company document
  const normalized = new Set(["admin"]);
  for (const item of list) {
    const tag = String(item || "").trim().toLowerCase();
    if (!tag) continue;
    if (tag === "admin" || tag === "all") {
      normalized.add(tag);
      continue;
    }
    if (!DEPT_SLUG_RE.test(tag) || RESERVED_DEPARTMENTS.has(tag) || tag === "executive") {
      return null;
    }
    const exists = await database.hasDepartment(tag, { allowDocumentOnly: false });
    if (!exists) return null;
    normalized.add(tag);
  }
  return Array.from(normalized).sort();
}

async function validateMetadataInput(body = {}, database) {
  const department = String(body.department || "operations").trim().toLowerCase();
  const validDept = await database.hasDepartment(department, { allowDocumentOnly: true });
  if (!validDept) {
    return { error: "Invalid department." };
  }

  const allowedRoles = await parseAllowedRoles(body.allowed_roles, database);
  if (!allowedRoles) {
    return { error: "Invalid allowed_roles values." };
  }

  return { department, allowedRoles };
}

function createDocumentRouter({ authService, database, ragClient, config, requireAuth, requireRole }) {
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

  const uploadLimiter = createUserLimiter({
    windowMs: 60 * 60 * 1000,
    max: config.uploadsPerHour,
    message: "You've reached the hourly upload limit. Please try again later.",
  });

  router.get("/", requireAuth, async (req, res, next) => {
    try {
      const context = await authService.getAuthoritativeContext(req.user.id);
      if (!context) {
        return res.status(401).json({ error: "Authentication required." });
      }
      const isAdmin = context.role === "admin";
      const documents = await database.listDocumentsForRoles(isAdmin, context.allowed_roles);
      return res.status(200).json({ documents });
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    "/",
    requireAuth,
    requireRole(["admin"]),
    uploadLimiter,
    upload.array("files", config.maxFilesPerUpload),
    async (req, res, next) => {
      try {
        const files = req.files || [];
        if (files.length === 0) {
          return res.status(400).json({ error: "Please select at least one file to upload." });
        }

        const meta = await validateMetadataInput(req.body || {}, database);
        if (meta.error) {
          return res.status(400).json({ error: meta.error });
        }

        const role = await authService.getAuthoritativeRole(req.user.id);
        const result = await ragClient.uploadDocuments(files, meta, role);

        // Mirror every successfully indexed document into PostgreSQL ACL table
        if (Array.isArray(result.results)) {
          for (const item of result.results) {
            if (item.status === "uploaded" && item.document) {
              await database.upsertDocument(item.document, req.user.id);
            }
          }
        }
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.patch("/:documentId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { documentId } = req.params;
      if (!DOC_ID_RE.test(documentId)) {
        return res.status(400).json({ error: "Invalid document ID." });
      }

      const meta = await validateMetadataInput(req.body || {}, database);
      if (meta.error) {
        return res.status(400).json({ error: meta.error });
      }

      const role = await authService.getAuthoritativeRole(req.user.id);
      // Qdrant first: it enforces access during search, so it must never lag behind
      await ragClient.updateDocumentMetadata(documentId, meta, role);
      const updated = await database.updateDocumentMetadata(documentId, meta);
      if (!updated) {
        return res.status(404).json({ error: "Document not found." });
      }
      return res.status(200).json({ document: updated });
    } catch (err) {
      return next(err);
    }
  });

  router.delete("/:documentId", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const { documentId } = req.params;
      if (!DOC_ID_RE.test(documentId)) {
        return res.status(400).json({ error: "Invalid document ID." });
      }

      const role = await authService.getAuthoritativeRole(req.user.id);
      const result = await ragClient.deleteDocument(documentId, role);
      await database.deleteDocumentRecord(documentId);
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createDocumentRouter, parseAllowedRoles, validateMetadataInput };

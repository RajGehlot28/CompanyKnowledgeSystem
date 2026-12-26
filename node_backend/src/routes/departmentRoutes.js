"use strict";

const express = require("express");
const { AuthError, DEPT_SLUG_RE, normalizeDepartmentInput } = require("../services/authService");
const { AUDIT_ACTIONS, diffFields } = require("../services/auditLog");

const PROTECTED_DEPARTMENTS = new Set(["operations", "executive"]);

function createDepartmentRouter({
  authService,
  auditLog,
  config,
  database,
  ragClient,
  requireAuth,
  requireRole,
}) {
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
      await auditLog.record({
        action: AUDIT_ACTIONS.DEPARTMENT_CREATED,
        actor: req.user,
        target: displayName,
        ip: req.ip,
      });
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

  // Admin-only safe delete: blocks protected defaults or departments still referenced by users/docs/ACLs
  router.delete("/:name", requireAuth, requireRole(["admin"]), async (req, res, next) => {
    try {
      const name = String(req.params.name || "").trim().toLowerCase();
      if (!DEPT_SLUG_RE.test(name)) {
        return res.status(400).json({ error: "Invalid department key." });
      }
      if (PROTECTED_DEPARTMENTS.has(name)) {
        return res.status(400).json({
          error: `Department '${name}' is system-protected and cannot be deleted.`,
        });
      }

      const usage = await database.getDepartmentUsage(name);
      if (!usage) {
        return res.status(404).json({ error: "Department not found." });
      }

      const { user_count: users, document_count: docs, acl_ref_count: aclRefs } = usage;
      const force = String(req.query.force || "").trim().toLowerCase() === "true";

      if ((users > 0 || docs > 0 || aclRefs > 0) && !force) {
        return res.status(409).json({
          error:
            `Cannot delete '${usage.display_name}': still used by ${users} user(s), ` +
            `${docs} document(s), and ${aclRefs} ACL tag(s). Reassign them first or confirm force delete.`,
        });
      }

      let reassignedUsers = 0;
      let updatedDocuments = 0;

      if (users > 0 || docs > 0 || aclRefs > 0) {
        const affectedDocs = await database.listDocumentsUsingDepartment(name);
        const actorRole = await authService.getAuthoritativeRole(req.user.id);

        for (const doc of affectedDocs) {
          const nextDepartment = doc.department === name ? "operations" : doc.department;
          // Strip deleted role tag without granting 'operations' access (prevents ACL leaks)
          const roleSet = new Set(
            (Array.isArray(doc.allowed_roles) ? doc.allowed_roles : []).filter((r) => r !== name)
          );
          roleSet.add("admin");
          const nextRoles = Array.from(roleSet).sort();
          const meta = { department: nextDepartment, allowedRoles: nextRoles };

          await ragClient.updateDocumentMetadata(doc.document_id, meta, actorRole);
          await database.updateDocumentMetadata(doc.document_id, meta);
          updatedDocuments += 1;
          await auditLog.record({
            action: AUDIT_ACTIONS.DOCUMENT_UPDATED,
            actor: req.user,
            target: doc.filename,
            details: {
              document_id: doc.document_id,
              changes: diffFields(
                doc,
                { department: nextDepartment, allowed_roles: nextRoles },
                ["department", "allowed_roles"]
              ),
              reason: "department_deleted",
            },
            ip: req.ip,
          });
        }

        if (users > 0) {
          reassignedUsers = await database.reassignUsersDepartment(name, "operations");
        }
      }

      await database.deleteDepartment(name);
      await auditLog.record({
        action: AUDIT_ACTIONS.DEPARTMENT_DELETED,
        actor: req.user,
        target: usage.display_name,
        details: { reassigned_users: reassignedUsers, updated_documents: updatedDocuments },
        ip: req.ip,
      });
      return res.status(200).json({
        deleted: true,
        name,
        reassigned_users: reassignedUsers,
        updated_documents: updatedDocuments,
        message: `Department '${usage.display_name}' deleted.`,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createDepartmentRouter };

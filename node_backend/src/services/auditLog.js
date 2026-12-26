"use strict";

const logger = require("../logger");

const AUDIT_ACTIONS = Object.freeze({
  LOGIN: "login",
  LOGIN_FAILED: "login_failed",
  LOGOUT: "logout",
  SIGNUP: "signup",
  ACCOUNT_LOCKED: "account_locked",
  USER_CREATED: "user_created",
  USER_UPDATED: "user_updated",
  DEPARTMENT_CREATED: "department_created",
  DEPARTMENT_DELETED: "department_deleted",
  DOCUMENT_UPLOADED: "document_uploaded",
  DOCUMENT_UPDATED: "document_updated",
  DOCUMENT_DELETED: "document_deleted",
  CHATS_VIEWED: "chats_viewed",
  OLD_DATA_DELETED: "old_data_deleted",
});

/** Compare two objects and return { field: [before, after] } for what changed. */
function diffFields(before, after, fields) {
  const changes = {};
  for (const field of fields) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      changes[field] = [before[field], after[field]];
    }
  }
  return changes;
}

/**
 * Permanent record of who did what. The action has already happened when it is
 * recorded, so a failed write is logged instead of being reported as a failed action.
 */
class AuditLog {
  constructor(database, { hideVisitors = false } = {}) {
    this.database = database;
    // In the public demo anyone can read the log, so it must not hold personal data
    this.hideVisitors = hideVisitors;
  }

  /** Leave out `actor` for things the system does by itself. Never put passwords in `details`. */
  async record({ action, actor = null, target = "", details = {}, ip = "" }) {
    const hideTarget = this.hideVisitors && action === AUDIT_ACTIONS.LOGIN_FAILED;
    try {
      await this.database.recordAudit({
        action,
        actorId: actor ? actor.id : null,
        actorEmail: actor ? actor.email : "",
        target: hideTarget ? "(hidden in the demo)" : String(target || "").slice(0, 300),
        details,
        ip: this.hideVisitors ? "" : ip || "",
      });
    } catch (err) {
      logger.error(`Could not write audit log entry '${action}': ${err.message}`);
    }
  }
}

module.exports = { AuditLog, AUDIT_ACTIONS, diffFields };

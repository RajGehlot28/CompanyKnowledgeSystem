"use strict";

const logger = require("../logger");
const { DEMO_ACCOUNTS } = require("../demo/demoData");
const { AUDIT_ACTIONS } = require("./auditLog");
const { EVENT_TYPES } = require("./securityEvents");
const {
  DUMMY_HASH,
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashSessionToken,
} = require("./passwordService");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEPT_SLUG_RE = /^[a-z][a-z0-9_]{1,30}$/;
const RESERVED_DEPARTMENTS = new Set([
  "admin",
  "all",
  "general",
  "user",
  "public",
  "internal",
  "confidential",
  "system",
  "none",
]);
const UNIQUE_VIOLATION = "23505";

class AuthError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function normalizeDepartmentInput(rawName) {
  const display = String(rawName || "").trim().replace(/\s+/g, " ");
  if (display.length < 2 || display.length > 40) {
    throw new AuthError("Department name must be between 2 and 40 characters.", 400);
  }
  const slug = display
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!DEPT_SLUG_RE.test(slug) || RESERVED_DEPARTMENTS.has(slug) || slug === "executive") {
    throw new AuthError(
      "Invalid or reserved department name. Use letters/numbers (2-31 chars slug).",
      400
    );
  }
  return { name: slug, displayName: display };
}

function normalizeEmail(rawEmail) {
  return String(rawEmail || "").trim().toLowerCase();
}

function parseEmail(rawEmail) {
  const email = normalizeEmail(rawEmail);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new AuthError("Please enter a valid email address.", 400);
  }
  return email;
}

function assertPasswordLength(password, label) {
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    throw new AuthError(`${label} must be between 8 and 128 characters.`, 400);
  }
}

function normalizeUserName(rawName, fallbackEmail = "") {
  const cleaned = String(rawName || "").trim().replace(/\s+/g, " ");
  if (!cleaned) {
    return fallbackEmail ? fallbackEmail.split("@")[0] : "";
  }
  if (cleaned.length < 2 || cleaned.length > 80) {
    throw new AuthError("Name must be between 2 and 80 characters.", 400);
  }
  return cleaned;
}

function computeEffectiveAllowedRoles(role, department) {
  if (role === "admin") {
    return ["admin"];
  }
  const dept = DEPT_SLUG_RE.test(department || "") ? department : "operations";
  return ["all", dept];
}

function formatUser(user) {
  const department = DEPT_SLUG_RE.test(user.department || "") ? user.department : "operations";
  const email = user.email || "";
  const name = user.name && String(user.name).trim() ? String(user.name).trim() : email.split("@")[0];
  return {
    id: user.id,
    name,
    email,
    role: user.role,
    department,
    allowed_roles: computeEffectiveAllowedRoles(user.role, department),
  };
}

class AuthService {
  constructor(database, { sessionTtlMs, loginMaxAttempts, loginLockMs }, securityEvents, auditLog) {
    this.database = database;
    this.securityEvents = securityEvents;
    this.auditLog = auditLog;
    this.sessionTtlMs = sessionTtlMs;
    this.loginMaxAttempts = loginMaxAttempts;
    this.loginLockMs = loginLockMs;
  }

  async _issueSession(user) {
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + this.sessionTtlMs).toISOString();
    await this.database.createSession(tokenHash, user.id, expiresAt);

    return {
      token,
      user: formatUser(user),
    };
  }

  async _parseDepartment(rawDepartment, errorMessage) {
    const department = String(rawDepartment || "").trim().toLowerCase();
    const exists = await this.database.hasDepartment(department, { allowDocumentOnly: false });
    if (!exists) {
      throw new AuthError(errorMessage, 400);
    }
    return department;
  }

  async _insertUser({ email, password, role, department, name }) {
    const duplicateMessage = "An account with that email already exists.";
    if (await this.database.findUserByEmail(email)) {
      throw new AuthError(duplicateMessage, 409);
    }
    try {
      return await this.database.createUser(email, hashPassword(password), role, department, name);
    } catch (err) {
      // Two signups with the same email can both pass the check above
      if (err && err.code === UNIQUE_VIOLATION) {
        throw new AuthError(duplicateMessage, 409);
      }
      throw err;
    }
  }

  async signupEmployee(rawEmail, password, department, rawName = undefined) {
    const email = parseEmail(rawEmail);
    const name = normalizeUserName(rawName, email);
    assertPasswordLength(password, "Password");

    const cleanDept = await this._parseDepartment(department, "Please select a valid department.");

    // Public signup can only ever create employees, never admins
    const user = await this._insertUser({ email, password, role: "user", department: cleanDept, name });
    return this._issueSession(user);
  }

  /**
   * Returns null for an unknown email, a wrong password and a locked account
   * alike. The caller must not try to tell them apart.
   */
  async login(rawEmail, password, portal = null) {
    const email = normalizeEmail(rawEmail);
    if (!email || typeof password !== "string" || password.length === 0) {
      return null;
    }

    const user = await this.database.claimLoginAttempt(
      email,
      this.loginMaxAttempts,
      this.loginLockMs
    );
    const valid = verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !valid) {
      if (user && user.failed_login_attempts >= this.loginMaxAttempts) {
        logger.warn(`Locked user ${user.id} after ${user.failed_login_attempts} failed logins.`);
        this.securityEvents.record({ type: EVENT_TYPES.LOGIN_LOCKED, user });
        // Not awaited: a slower reply would show that this account exists
        this.auditLog.record({ action: AUDIT_ACTIONS.ACCOUNT_LOCKED, target: user.email });
      }
      return null;
    }
    await this.database.resetLoginAttempts(user.id);

    if (portal === "admin" && user.role !== "admin") {
      throw new AuthError("This login page is for administrators only.", 403);
    }
    if (portal === "employee" && user.role !== "user") {
      throw new AuthError("Please use the Admin Login page for administrator accounts.", 403);
    }

    return this._issueSession(user);
  }

  /** Sign a visitor in to one of the shared demo accounts. */
  async startDemoSession(kind) {
    const user = await this.database.findUserByEmail(DEMO_ACCOUNTS[kind].email);
    if (!user) {
      throw new AuthError("The demo is still starting. Please try again in a minute.", 503);
    }
    return this._issueSession(user);
  }

  async logout(token) {
    if (!token) {
      return;
    }
    await this.database.deleteSession(hashSessionToken(token));
  }

  async resolveAuthenticatedUser(token) {
    if (!token) {
      return null;
    }
    const tokenHash = hashSessionToken(token);
    const session = await this.database.findSessionByTokenHash(tokenHash);
    if (!session) {
      return null;
    }

    if (new Date(session.expires_at).getTime() <= Date.now()) {
      await this.database.deleteSession(tokenHash);
      return null;
    }

    const user = await this.database.findUserById(session.user_id);
    if (!user) {
      await this.database.deleteSession(tokenHash);
      return null;
    }

    return formatUser(user);
  }

  async getAuthoritativeContext(userId) {
    const user = await this.database.findUserById(userId);
    if (!user) {
      return null;
    }
    return formatUser(user);
  }

  async createUserByAdmin({ name: rawName, email: rawEmail, password, role = "user", department }) {
    const email = parseEmail(rawEmail);
    const name = normalizeUserName(rawName, email);
    assertPasswordLength(password, "Password");
    const cleanRole = String(role || "user").trim().toLowerCase();
    if (cleanRole !== "user" && cleanRole !== "admin") {
      throw new AuthError("Role must be 'user' or 'admin'.", 400);
    }

    const cleanDept = await this._parseDepartment(
      department || "operations",
      "Please select a valid department."
    );
    return this._insertUser({ email, password, role: cleanRole, department: cleanDept, name });
  }

  async updateUserByAdmin(userId, { name: rawName, email: rawEmail, password, department }, actorUserId) {
    const target = await this.database.findUserById(userId);
    if (!target) {
      throw new AuthError("User not found.", 404);
    }

    const patch = {};
    let passwordChanged = false;

    if (rawName !== undefined) {
      const cleanedName = String(rawName || "").trim().replace(/\s+/g, " ");
      if (cleanedName.length < 2 || cleanedName.length > 80) {
        throw new AuthError("Name must be between 2 and 80 characters.", 400);
      }
      patch.name = cleanedName;
    }

    if (rawEmail !== undefined) {
      const email = parseEmail(rawEmail);
      if (email !== target.email.toLowerCase()) {
        const existing = await this.database.findUserByEmail(email);
        if (existing && existing.id !== userId) {
          throw new AuthError("Another account already uses that email.", 409);
        }
        patch.email = email;
      }
    }

    if (password !== undefined && String(password).length > 0) {
      assertPasswordLength(password, "New password");
      patch.passwordHash = hashPassword(password);
      passwordChanged = true;
    }

    if (department !== undefined) {
      patch.department = await this._parseDepartment(department, "Invalid department.");
    }

    let updated;
    try {
      updated = await this.database.updateUserByAdmin(userId, patch);
    } catch (err) {
      if (err && err.code === UNIQUE_VIOLATION) {
        throw new AuthError("Another account already uses that email.", 409);
      }
      throw err;
    }

    if (passwordChanged) {
      await this.database.deleteUserSessions(userId);
    }

    return {
      user: updated,
      previous: target,
      passwordChanged,
      reauthRequired: Boolean(passwordChanged && userId === actorUserId),
    };
  }

  async getAuthoritativeRole(userId) {
    return this.database.getUserRoleById(userId);
  }
}

module.exports = {
  AuthService,
  AuthError,
  DEPT_SLUG_RE,
  RESERVED_DEPARTMENTS,
  normalizeDepartmentInput,
  normalizeEmail,
  computeEffectiveAllowedRoles,
  EMAIL_RE,
};

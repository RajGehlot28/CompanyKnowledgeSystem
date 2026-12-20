"use strict";

const {
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashSessionToken,
} = require("./passwordService");

const USERNAME_RE = /^[A-Za-z0-9._-]+$/;
const EMPLOYEE_DEPARTMENTS = new Set(["general", "hr", "sales", "legal"]);
const DOCUMENT_DEPARTMENTS = new Set(["general", "hr", "sales", "legal", "executive"]);
const SENSITIVITIES = new Set(["public", "internal", "confidential"]);
const VALID_ACL_TAGS = new Set(["admin", "all", "general", "hr", "sales", "legal"]);

class AuthError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function computeEffectiveAllowedRoles(role, department) {
  if (role === "admin") {
    return ["admin"];
  }
  const dept = EMPLOYEE_DEPARTMENTS.has(department) ? department : "general";
  return dept === "general" ? ["all", "general"] : ["all", dept];
}

function formatUser(user) {
  const department = user.department || "general";
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    department,
    allowed_roles: computeEffectiveAllowedRoles(user.role, department),
  };
}

class AuthService {
  constructor(database, sessionTtlMs) {
    this.database = database;
    this.sessionTtlMs = sessionTtlMs;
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

  async signupEmployee(username, password, department = "general") {
    const cleanUsername = String(username || "").trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 50 || !USERNAME_RE.test(cleanUsername)) {
      throw new AuthError(
        "Username must be 3-50 characters and contain only letters, numbers, '.', '_', or '-'.",
        400
      );
    }
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      throw new AuthError("Password must be between 8 and 128 characters.", 400);
    }

    const cleanDept = String(department || "general").trim().toLowerCase();
    if (!EMPLOYEE_DEPARTMENTS.has(cleanDept)) {
      throw new AuthError("Please select a valid department (general, hr, sales, or legal).", 400);
    }

    const existing = await this.database.findUserByUsername(cleanUsername);
    if (existing) {
      throw new AuthError("An account with that username already exists.", 409);
    }

    let user;
    try {
      // Public signup always assigns the 'user' (employee) role — never admin
      user = await this.database.createUser(
        cleanUsername,
        hashPassword(password),
        "user",
        cleanDept
      );
    } catch (err) {
      if (err && err.code === "23505") {
        throw new AuthError("An account with that username already exists.", 409);
      }
      throw err;
    }

    return this._issueSession(user);
  }

  async login(username, password, portal = null) {
    const cleanUsername = String(username || "").trim();
    if (!cleanUsername || typeof password !== "string" || password.length === 0) {
      return null;
    }

    const user = await this.database.findUserByUsername(cleanUsername);
    if (!user) {
      return null;
    }

    const valid = verifyPassword(password, user.password_hash);
    if (!valid) {
      return null;
    }

    if (portal === "admin" && user.role !== "admin") {
      throw new AuthError("This login page is for administrators only.", 403);
    }
    if (portal === "employee" && user.role !== "user") {
      throw new AuthError("Please use the Admin Login page for administrator accounts.", 403);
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

    // Fetch authoritative user role and department directly from PostgreSQL using user_id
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

  async getAuthoritativeRole(userId) {
    return this.database.getUserRoleById(userId);
  }
}

module.exports = {
  AuthService,
  AuthError,
  EMPLOYEE_DEPARTMENTS,
  DOCUMENT_DEPARTMENTS,
  SENSITIVITIES,
  VALID_ACL_TAGS,
  computeEffectiveAllowedRoles,
};

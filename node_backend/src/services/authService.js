"use strict";

const {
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
const EMPLOYEE_DEPARTMENTS = new Set([
  "hr",
  "sales",
  "legal",
  "finance",
  "engineering",
  "marketing",
  "operations",
]);
const DOCUMENT_DEPARTMENTS = new Set([
  ...EMPLOYEE_DEPARTMENTS,
  "executive",
]);
const VALID_ACL_TAGS = new Set([...EMPLOYEE_DEPARTMENTS, "admin", "all"]);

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

class AuthError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function normalizeEmail(rawEmail) {
  return String(rawEmail || "").trim().toLowerCase();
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

  async signupEmployee(rawEmail, password, department, rawName = undefined) {
    const email = normalizeEmail(rawEmail);
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      throw new AuthError("Please enter a valid email address.", 400);
    }
    const name = normalizeUserName(rawName, email);
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      throw new AuthError("Password must be between 8 and 128 characters.", 400);
    }

    const cleanDept = String(department || "").trim().toLowerCase();
    const validDept = await this.database.hasDepartment(cleanDept, { allowDocumentOnly: false });
    if (!validDept) {
      throw new AuthError("Please select a valid department.", 400);
    }

    const existing = await this.database.findUserByEmail(email);
    if (existing) {
      throw new AuthError("An account with that email already exists.", 409);
    }

    let user;
    try {
      // Public signup always assigns the 'user' (employee) role — never admin
      user = await this.database.createUser(
        email,
        hashPassword(password),
        "user",
        cleanDept,
        name
      );
    } catch (err) {
      if (err && err.code === "23505") {
        throw new AuthError("An account with that email already exists.", 409);
      }
      throw err;
    }

    return this._issueSession(user);
  }

  async login(rawEmail, password, portal = null) {
    const email = normalizeEmail(rawEmail);
    if (!email || typeof password !== "string" || password.length === 0) {
      return null;
    }

    const user = await this.database.findUserByEmail(email);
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
    const email = normalizeEmail(rawEmail);
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      throw new AuthError("Please enter a valid email address.", 400);
    }
    const name = normalizeUserName(rawName, email);
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      throw new AuthError("Password must be between 8 and 128 characters.", 400);
    }
    const cleanRole = String(role || "user").trim().toLowerCase();
    if (cleanRole !== "user" && cleanRole !== "admin") {
      throw new AuthError("Role must be 'user' or 'admin'.", 400);
    }

    const cleanDept = String(department || "operations").trim().toLowerCase();
    const validDept = await this.database.hasDepartment(cleanDept, { allowDocumentOnly: false });
    if (!validDept) {
      throw new AuthError("Please select a valid department.", 400);
    }

    const existing = await this.database.findUserByEmail(email);
    if (existing) {
      throw new AuthError("An account with that email already exists.", 409);
    }

    try {
      return await this.database.createUser(email, hashPassword(password), cleanRole, cleanDept, name);
    } catch (err) {
      if (err && err.code === "23505") {
        throw new AuthError("An account with that email already exists.", 409);
      }
      throw err;
    }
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
      const email = normalizeEmail(rawEmail);
      if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
        throw new AuthError("Please enter a valid email address.", 400);
      }
      if (email !== target.email.toLowerCase()) {
        const existing = await this.database.findUserByEmail(email);
        if (existing && existing.id !== userId) {
          throw new AuthError("Another account already uses that email.", 409);
        }
        patch.email = email;
      }
    }

    if (password !== undefined && String(password).length > 0) {
      if (typeof password !== "string" || password.length < 8 || password.length > 128) {
        throw new AuthError("New password must be between 8 and 128 characters.", 400);
      }
      patch.passwordHash = hashPassword(password);
      passwordChanged = true;
    }

    if (department !== undefined) {
      const cleanDept = String(department || "").trim().toLowerCase();
      const validDept = await this.database.hasDepartment(cleanDept, { allowDocumentOnly: false });
      if (!validDept) {
        throw new AuthError("Invalid department.", 400);
      }
      patch.department = cleanDept;
    }

    let updated;
    try {
      updated = await this.database.updateUserByAdmin(userId, patch);
    } catch (err) {
      if (err && err.code === "23505") {
        throw new AuthError("Another account already uses that email.", 409);
      }
      throw err;
    }

    if (passwordChanged) {
      await this.database.deleteUserSessions(userId);
    }

    return {
      user: updated,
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
  EMPLOYEE_DEPARTMENTS,
  DOCUMENT_DEPARTMENTS,
  VALID_ACL_TAGS,
  DEPT_SLUG_RE,
  RESERVED_DEPARTMENTS,
  normalizeDepartmentInput,
  computeEffectiveAllowedRoles,
};

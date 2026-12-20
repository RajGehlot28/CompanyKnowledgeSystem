"use strict";

const {
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashSessionToken,
} = require("./passwordService");

const USERNAME_RE = /^[A-Za-z0-9._-]+$/;

class AuthError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

class AuthService {
  constructor(database, sessionTtlMs) {
    this.database = database;
    this.sessionTtlMs = sessionTtlMs;
  }

  async _issueSession(user) {
    // Store only the SHA-256 hash of the session token in PostgreSQL
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + this.sessionTtlMs).toISOString();
    await this.database.createSession(tokenHash, user.id, expiresAt);

    return {
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    };
  }

  async signupEmployee(username, password) {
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

    const existing = await this.database.findUserByUsername(cleanUsername);
    if (existing) {
      throw new AuthError("An account with that username already exists.", 409);
    }

    let user;
    try {
      // Public signup always assigns the 'user' (employee) role — never admin
      user = await this.database.createUser(cleanUsername, hashPassword(password), "user");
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

    // Enforce separation between Admin Login and Employee Login pages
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

    // Fetch authoritative user info and role directly from PostgreSQL using user_id
    const user = await this.database.findUserById(session.user_id);
    if (!user) {
      await this.database.deleteSession(tokenHash);
      return null;
    }

    return {
      id: user.id,
      username: user.username,
      role: user.role,
    };
  }

  async getAuthoritativeRole(userId) {
    return this.database.getUserRoleById(userId);
  }
}

module.exports = { AuthService, AuthError };

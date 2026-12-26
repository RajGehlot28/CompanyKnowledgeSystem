"use strict";

const { DEMO_EMAILS } = require("../demo/demoData");

const SAFE_METHODS = new Set(["GET", "HEAD"]);
// Everything else that changes data is blocked for the shared demo accounts
const DEMO_ALLOWED_PATHS = new Set(["/api/ask", "/api/chat/new"]);

function createAuthMiddleware(authService, sessionCookieName) {
  async function requireAuth(req, res, next) {
    try {
      const token = req.cookies ? req.cookies[sessionCookieName] : null;
      const user = await authService.resolveAuthenticatedUser(token);
      if (!user) {
        return res.status(401).json({ error: "Authentication required." });
      }
      const readOnly = DEMO_EMAILS.has(user.email);
      if (readOnly && !SAFE_METHODS.has(req.method) && !DEMO_ALLOWED_PATHS.has(req.baseUrl + req.path)) {
        return res.status(403).json({
          error: "This demo is read-only, so changes are turned off. Everything else works.",
        });
      }
      req.user = user;
      req.sessionToken = token;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  function requireRole(allowedRoles) {
    const roleSet = new Set(allowedRoles);
    return async (req, res, next) => {
      try {
        if (!req.user) {
          return res.status(401).json({ error: "Authentication required." });
        }
        // Re-read authoritative role from PostgreSQL by user_id before authorizing
        const currentRole = await authService.getAuthoritativeRole(req.user.id);
        if (!currentRole || !roleSet.has(currentRole)) {
          return res.status(403).json({ error: "You do not have permission to perform this action." });
        }
        req.user.role = currentRole;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  return { requireAuth, requireRole };
}

module.exports = { createAuthMiddleware };

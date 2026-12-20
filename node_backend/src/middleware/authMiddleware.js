"use strict";

function createAuthMiddleware(authService, sessionCookieName) {
  async function requireAuth(req, res, next) {
    try {
      const token = req.cookies ? req.cookies[sessionCookieName] : null;
      const user = await authService.resolveAuthenticatedUser(token);
      if (!user) {
        return res.status(401).json({ error: "Authentication required." });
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

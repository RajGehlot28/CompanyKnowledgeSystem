"use strict";

const express = require("express");
const rateLimit = require("express-rate-limit");
const { AuthError, EMAIL_RE, normalizeEmail } = require("../services/authService");
const { DEMO_ACCOUNTS } = require("../demo/demoData");
const { AUDIT_ACTIONS } = require("../services/auditLog");

const VALID_PORTALS = new Set(["admin", "employee"]);

function createAuthRouter({ authService, auditLog, config, requireAuth }) {
  const router = express.Router();

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many login attempts. Please try again later." },
  });

  const signupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many signup attempts. Please try again later." },
  });

  const lockMinutes = Math.ceil(config.loginLockMs / 60000);
  // Sent for every failed login, so it doesn't reveal which accounts exist or are locked
  const loginFailedMessage =
    "Invalid email or password. After several failed attempts, " +
    `sign-in is paused for ${lockMinutes} minutes.`;

  function cookieOptions() {
    return {
      httpOnly: true,
      sameSite: "lax",
      secure: config.cookieSecure,
      path: "/",
      maxAge: config.sessionTtlMs,
    };
  }

  function recordFailedLogin(req, email, reason) {
    const typed = normalizeEmail(email);
    return auditLog.record({
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      // People sometimes type their password here, so only keep real addresses
      target: EMAIL_RE.test(typed) ? typed : "(not an email address)",
      details: { reason },
      ip: req.ip,
    });
  }

  router.post("/signup", signupLimiter, async (req, res, next) => {
    try {
      if (config.demoMode) {
        return res.status(403).json({ error: "Sign up is turned off in this demo." });
      }
      const { name, email, password, department } = req.body || {};
      if (typeof email !== "string" || typeof password !== "string") {
        return res.status(400).json({ error: "Email and password are required." });
      }

      // Role field in the body is intentionally ignored — signup is employee-only
      const result = await authService.signupEmployee(email, password, department, name);
      await auditLog.record({
        action: AUDIT_ACTIONS.SIGNUP,
        actor: result.user,
        target: result.user.email,
        details: { department: result.user.department },
        ip: req.ip,
      });
      res.cookie(config.sessionCookieName, result.token, cookieOptions());
      return res.status(201).json({ user: result.user });
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  router.post("/login", loginLimiter, async (req, res, next) => {
    try {
      const { email, password, portal } = req.body || {};
      if (typeof email !== "string" || typeof password !== "string") {
        return res.status(400).json({ error: "Email and password are required." });
      }

      let normalizedPortal = null;
      if (portal !== undefined && portal !== null && String(portal).trim() !== "") {
        const candidate = String(portal).trim().toLowerCase();
        if (!VALID_PORTALS.has(candidate)) {
          return res.status(400).json({ error: "Invalid login portal." });
        }
        normalizedPortal = candidate;
      }

      const result = await authService.login(email, password, normalizedPortal);
      if (!result) {
        await recordFailedLogin(req, email, "wrong_credentials_or_locked");
        return res.status(401).json({ error: loginFailedMessage });
      }

      await auditLog.record({ action: AUDIT_ACTIONS.LOGIN, actor: result.user, ip: req.ip });
      res.cookie(config.sessionCookieName, result.token, cookieOptions());
      return res.status(200).json({ user: result.user });
    } catch (err) {
      if (err instanceof AuthError) {
        // The password was right, but for the other login page
        await recordFailedLogin(req, req.body.email, "wrong_login_page");
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  if (config.demoMode) {
    router.post("/demo", loginLimiter, async (req, res, next) => {
      try {
        const kind = req.body ? req.body.account : "";
        if (typeof kind !== "string" || !Object.hasOwn(DEMO_ACCOUNTS, kind)) {
          return res.status(400).json({ error: "Choose the employee or admin demo." });
        }
        const result = await authService.startDemoSession(kind);
        await auditLog.record({ action: AUDIT_ACTIONS.LOGIN, actor: result.user, ip: req.ip });
        res.cookie(config.sessionCookieName, result.token, cookieOptions());
        return res.status(200).json({ user: result.user });
      } catch (err) {
        if (err instanceof AuthError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        return next(err);
      }
    });
  }

  router.post("/logout", async (req, res, next) => {
    try {
      const token = req.cookies ? req.cookies[config.sessionCookieName] : null;
      const user = await authService.resolveAuthenticatedUser(token);
      await authService.logout(token);
      if (user) {
        await auditLog.record({ action: AUDIT_ACTIONS.LOGOUT, actor: user, ip: req.ip });
      }
      res.clearCookie(config.sessionCookieName, {
        httpOnly: true,
        sameSite: "lax",
        secure: config.cookieSecure,
        path: "/",
      });
      return res.status(200).json({ message: "Logged out successfully." });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/me", requireAuth, (req, res) => {
    return res.status(200).json({ user: req.user });
  });

  return router;
}

module.exports = { createAuthRouter };

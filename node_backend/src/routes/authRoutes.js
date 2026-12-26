"use strict";

const express = require("express");
const rateLimit = require("express-rate-limit");
const { AuthError } = require("../services/authService");

const VALID_PORTALS = new Set(["admin", "employee"]);

function createAuthRouter({ authService, config, requireAuth }) {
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

  router.post("/signup", signupLimiter, async (req, res, next) => {
    try {
      const { name, email, password, department } = req.body || {};
      if (typeof email !== "string" || typeof password !== "string") {
        return res.status(400).json({ error: "Email and password are required." });
      }

      // Role field in the body is intentionally ignored — signup is employee-only
      const result = await authService.signupEmployee(email, password, department, name);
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
        return res.status(401).json({ error: loginFailedMessage });
      }

      res.cookie(config.sessionCookieName, result.token, cookieOptions());
      return res.status(200).json({ user: result.user });
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  router.post("/logout", async (req, res, next) => {
    try {
      const token = req.cookies ? req.cookies[config.sessionCookieName] : null;
      await authService.logout(token);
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

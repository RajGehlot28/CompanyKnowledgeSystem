"use strict";

const rateLimit = require("express-rate-limit");

/**
 * Limit requests per logged-in account. Must run after requireAuth.
 * Counts by user id because an email can be changed and an IP can be shared.
 * `perVisitor` adds the IP, for demo accounts that many people use at once.
 */
function createUserLimiter({ windowMs, max, message, perVisitor = false }) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => (perVisitor ? `user:${req.user.id}:${req.ip}` : `user:${req.user.id}`),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message },
  });
}

/** Seconds until the daily counters start again at midnight UTC. */
function secondsUntilUtcMidnight(now = new Date()) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((midnight - now.getTime()) / 1000);
}

module.exports = { createUserLimiter, secondsUntilUtcMidnight };

"use strict";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isSameHost(origin, host) {
  try {
    return new URL(origin).host === host;
  } catch {
    // Sandboxed pages send the literal string "null"
    return false;
  }
}

/**
 * Block state-changing requests that another website makes with a user's cookie.
 * Browsers always send Origin or Sec-Fetch-Site on these. Clients that send
 * neither, like curl, don't carry someone else's cookie, so they pass.
 */
function createOriginCheck(allowedOrigins = []) {
  const allowed = new Set(allowedOrigins);

  return function originCheck(req, res, next) {
    if (SAFE_METHODS.has(req.method)) {
      return next();
    }

    const origin = req.headers.origin;
    const fetchSite = req.headers["sec-fetch-site"];
    const trusted = origin
      ? allowed.has(origin) || isSameHost(origin, req.headers.host)
      : !fetchSite || fetchSite === "same-origin" || fetchSite === "none";

    if (!trusted) {
      return res.status(403).json({ error: "Request blocked: it came from another site." });
    }
    return next();
  };
}

module.exports = { createOriginCheck };

"use strict";

const REDACT_RE = /(api[_-]?key|token|secret|password|authorization|cookie)(["']?\s*[:=]\s*["']?)([^"'\s,;]+)/gi;

function sanitize(value) {
  return String(value).replace(REDACT_RE, "$1$2[REDACTED]");
}

function log(level, message) {
  const ts = new Date().toISOString();
  const line = `${ts} | ${level} | node_backend | ${sanitize(message)}`;
  if (level === "ERROR") {
    console.error(line);
  } else if (level === "WARN") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

module.exports = {
  info: (msg) => log("INFO", msg),
  warn: (msg) => log("WARN", msg),
  error: (msg) => log("ERROR", msg),
};

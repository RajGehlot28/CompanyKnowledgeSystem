"use strict";

const path = require("path");
require("dotenv").config();

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }
  return value;
}

function parseOptionalBool(raw, fallback = null) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

function loadConfig(overrides = {}) {
  const nodeEnv = (overrides.nodeEnv || process.env.NODE_ENV || "development").trim().toLowerCase();
  const port = overrides.port ?? parsePositiveInt(process.env.PORT, 3000, "PORT");
  const ragServiceUrl = (overrides.ragServiceUrl || process.env.RAG_SERVICE_URL || "http://127.0.0.1:8000")
    .trim()
    .replace(/\/+$/, "");
  const internalApiKey = (overrides.internalApiKey ?? process.env.INTERNAL_API_KEY ?? "").trim();

  // PostgreSQL settings (DATABASE_URL is primary for Render Cloud Postgres)
  const databaseUrl = (overrides.databaseUrl ?? process.env.DATABASE_URL ?? "").trim();
  const dbHost = (overrides.dbHost ?? process.env.DB_HOST ?? "").trim();
  const dbPort = overrides.dbPort ?? parsePositiveInt(process.env.DB_PORT, 5432, "DB_PORT");
  const dbName = (overrides.dbName ?? process.env.DB_NAME ?? "").trim();
  const dbUser = (overrides.dbUser ?? process.env.DB_USER ?? "").trim();
  const dbPassword = overrides.dbPassword ?? process.env.DB_PASSWORD ?? "";
  const dbSsl = overrides.dbSsl ?? parseOptionalBool(process.env.DB_SSL, null);
  const dbSslRejectUnauthorized =
    overrides.dbSslRejectUnauthorized ??
    parseOptionalBool(process.env.DB_SSL_REJECT_UNAUTHORIZED, false);
  const dbSslCa = (overrides.dbSslCa ?? process.env.DB_SSL_CA ?? "").trim();
  const dbPoolMax = overrides.dbPoolMax ?? parsePositiveInt(process.env.DB_POOL_MAX, 10, "DB_POOL_MAX");

  const sessionCookieName = (process.env.SESSION_COOKIE_NAME || "eki_session").trim();
  const sessionTtlHours = parsePositiveInt(process.env.SESSION_TTL_HOURS, 168, "SESSION_TTL_HOURS");
  const cookieSecure =
    overrides.cookieSecure ??
    (process.env.COOKIE_SECURE
      ? process.env.COOKIE_SECURE.trim().toLowerCase() === "true"
      : nodeEnv === "production");
  const maxFileSizeMb = parsePositiveInt(process.env.MAX_FILE_SIZE_MB, 10, "MAX_FILE_SIZE_MB");
  const maxFilesPerUpload = parsePositiveInt(
    process.env.MAX_FILES_PER_UPLOAD,
    10,
    "MAX_FILES_PER_UPLOAD"
  );
  const ragTimeoutMs = parsePositiveInt(process.env.RAG_TIMEOUT_MS, 45000, "RAG_TIMEOUT_MS");
  const chatHistoryWindow =
    overrides.chatHistoryWindow ??
    Math.min(parsePositiveInt(process.env.CHAT_HISTORY_WINDOW, 10, "CHAT_HISTORY_WINDOW"), 10);
  const chatIdleHours =
    overrides.chatIdleHours ??
    parsePositiveInt(process.env.CHAT_IDLE_HOURS, 2, "CHAT_IDLE_HOURS");

  const seedAdminEmail = (
    overrides.seedAdminEmail ?? process.env.SEED_ADMIN_EMAIL ?? "admin@mail.com"
  ).trim().toLowerCase();
  const seedAdminPassword = (overrides.seedAdminPassword ?? process.env.SEED_ADMIN_PASSWORD ?? "").trim();
  const seedUserEmail = (
    overrides.seedUserEmail ?? process.env.SEED_USER_EMAIL ?? "employee@mail.com"
  ).trim().toLowerCase();
  const seedUserPassword = (overrides.seedUserPassword ?? process.env.SEED_USER_PASSWORD ?? "").trim();

  if (nodeEnv === "production" && !internalApiKey) {
    throw new Error("INTERNAL_API_KEY is required in production.");
  }

  return Object.freeze({
    nodeEnv,
    port,
    ragServiceUrl,
    internalApiKey,
    databaseUrl,
    dbHost,
    dbPort,
    dbName,
    dbUser,
    dbPassword,
    dbSsl,
    dbSslRejectUnauthorized,
    dbSslCa,
    dbPoolMax,
    sessionCookieName,
    sessionTtlMs: sessionTtlHours * 60 * 60 * 1000,
    cookieSecure,
    maxFileSizeBytes: maxFileSizeMb * 1024 * 1024,
    maxFileSizeMb,
    maxFilesPerUpload,
    ragTimeoutMs,
    chatHistoryWindow,
    chatIdleHours,
    seedAdminEmail,
    seedAdminPassword,
    seedUserEmail,
    seedUserPassword,
    frontendDir: path.join(__dirname, "..", "..", "frontend"),
  });
}

module.exports = { loadConfig };

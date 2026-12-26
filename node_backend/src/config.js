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

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Environment variable ${name} must be zero or a positive integer.`);
  }
  return Number(text);
}

function parseOrigins(raw) {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      try {
        return new URL(item).origin;
      } catch {
        throw new Error(`ALLOWED_ORIGINS contains an invalid URL: ${item}`);
      }
    });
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
  const allowInsecureCookies =
    overrides.allowInsecureCookies ?? parseOptionalBool(process.env.ALLOW_INSECURE_COOKIES, false);
  const allowedOrigins = parseOrigins(overrides.allowedOrigins ?? process.env.ALLOWED_ORIGINS);
  const trustProxy =
    overrides.trustProxy ?? parseNonNegativeInt(process.env.TRUST_PROXY, 0, "TRUST_PROXY");

  const limit = (key, envName, fallback) =>
    overrides[key] ?? parsePositiveInt(process.env[envName], fallback, envName);
  const loginMaxAttempts = limit("loginMaxAttempts", "LOGIN_MAX_ATTEMPTS", 5);
  const loginLockMinutes = limit("loginLockMinutes", "LOGIN_LOCK_MINUTES", 15);
  const apiRequestsPerMinute = limit("apiRequestsPerMinute", "API_REQUESTS_PER_MINUTE", 120);
  const askPerMinute = limit("askPerMinute", "ASK_PER_MINUTE", 15);
  const askPerDay = limit("askPerDay", "ASK_PER_DAY", 200);
  const askTokensPerDay = limit("askTokensPerDay", "ASK_TOKENS_PER_DAY", 300000);
  const uploadsPerHour = limit("uploadsPerHour", "UPLOADS_PER_HOUR", 10);

  // All accounts together. Protects the LLM bill when many people ask at once
  const askTotalPerDay = limit("askTotalPerDay", "ASK_TOTAL_PER_DAY", 2000);

  // Public demo: sign-in without a password, read-only shared accounts, no sign-up
  const demoMode = overrides.demoMode ?? parseOptionalBool(process.env.DEMO_MODE, false);
  const demoAsksPerHour = limit("demoAsksPerHour", "DEMO_ASKS_PER_HOUR", 30);

  const alertBlockedCount = limit("alertBlockedCount", "ALERT_BLOCKED_COUNT", 5);
  const alertWindowMinutes = limit("alertWindowMinutes", "ALERT_WINDOW_MINUTES", 10);
  const alertCooldownMinutes = limit("alertCooldownMinutes", "ALERT_COOLDOWN_MINUTES", 60);

  const chatRetentionDays = limit("chatRetentionDays", "CHAT_RETENTION_DAYS", 90);
  const securityEventRetentionDays = limit(
    "securityEventRetentionDays",
    "SECURITY_EVENT_RETENTION_DAYS",
    90
  );

  // Security alerts are emailed only when SMTP_HOST is set
  const smtpHost = (overrides.smtpHost ?? process.env.SMTP_HOST ?? "").trim();
  const smtpPort = overrides.smtpPort ?? parsePositiveInt(process.env.SMTP_PORT, 587, "SMTP_PORT");
  const smtpUser = (overrides.smtpUser ?? process.env.SMTP_USER ?? "").trim();
  const smtpPassword = overrides.smtpPassword ?? process.env.SMTP_PASSWORD ?? "";
  const alertEmailFrom = (process.env.ALERT_EMAIL_FROM || smtpUser).trim();
  const alertEmailTo = String(overrides.alertEmailTo ?? process.env.ALERT_EMAIL_TO ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (smtpHost && !alertEmailFrom) {
    throw new Error("Set ALERT_EMAIL_FROM or SMTP_USER so alert emails have a sender.");
  }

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

  if (nodeEnv === "production" && !cookieSecure && !allowInsecureCookies) {
    throw new Error(
      "COOKIE_SECURE must be true in production. To run over plain HTTP on your own machine, set ALLOW_INSECURE_COOKIES=true."
    );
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
    allowedOrigins,
    trustProxy,
    loginMaxAttempts,
    loginLockMs: loginLockMinutes * 60 * 1000,
    apiRequestsPerMinute,
    askPerMinute,
    askPerDay,
    askTokensPerDay,
    uploadsPerHour,
    askTotalPerDay,
    demoMode,
    demoAsksPerHour,
    alertBlockedCount,
    alertWindowMs: alertWindowMinutes * 60 * 1000,
    alertCooldownMs: alertCooldownMinutes * 60 * 1000,
    chatRetentionDays,
    securityEventRetentionDays,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPassword,
    alertEmailFrom,
    alertEmailTo,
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

"use strict";

const { Pool } = require("pg");
const { hashPassword } = require("../services/passwordService");
const logger = require("../logger");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`;

function resolveSslOption(config) {
  const hostHint = `${config.databaseUrl || ""} ${config.dbHost || ""}`.toLowerCase();
  const autoEnableSsl = hostHint.includes("render.com") || hostHint.includes("sslmode=require");
  const useSsl = config.dbSsl !== null ? config.dbSsl : autoEnableSsl;

  if (!useSsl) {
    return false;
  }

  const sslOptions = {
    rejectUnauthorized: Boolean(config.dbSslRejectUnauthorized),
  };
  if (config.dbSslCa) {
    // Allow PEM newlines passed via env var (\n escaped)
    sslOptions.ca = config.dbSslCa.replace(/\\n/g, "\n");
    sslOptions.rejectUnauthorized = true;
  }
  return sslOptions;
}

function stripSslModeParam(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.delete("sslmode");
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function buildPoolConfig(config) {
  const ssl = resolveSslOption(config);

  if (config.databaseUrl) {
    return {
      // Remove sslmode from URL so our explicit ssl config is not overridden by pg
      connectionString: ssl ? stripSslModeParam(config.databaseUrl) : config.databaseUrl,
      ssl,
      max: config.dbPoolMax,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    };
  }

  if (!config.dbHost || !config.dbName || !config.dbUser) {
    throw new Error(
      "PostgreSQL configuration missing. Set DATABASE_URL (recommended for Render) or DB_HOST/DB_NAME/DB_USER/DB_PASSWORD in node_backend/.env."
    );
  }

  return {
    host: config.dbHost,
    port: config.dbPort,
    database: config.dbName,
    user: config.dbUser,
    password: config.dbPassword,
    ssl,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  };
}

class AppDatabase {
  constructor(pool) {
    this.pool = pool;
  }

  async initialize() {
    await this.pool.query(SCHEMA_SQL);
  }

  async findUserByUsername(username) {
    const { rows } = await this.pool.query(
      "SELECT id, username, password_hash, role, created_at FROM users WHERE username = $1",
      [username]
    );
    return rows[0] || null;
  }

  async findUserById(userId) {
    const { rows } = await this.pool.query(
      "SELECT id, username, role, created_at FROM users WHERE id = $1",
      [userId]
    );
    return rows[0] || null;
  }

  async getUserRoleById(userId) {
    const { rows } = await this.pool.query(
      "SELECT role FROM users WHERE id = $1",
      [userId]
    );
    return rows[0] ? rows[0].role : null;
  }

  async countUsers() {
    const { rows } = await this.pool.query("SELECT COUNT(*)::int AS count FROM users");
    return rows[0] ? rows[0].count : 0;
  }

  async createUser(username, passwordHash, role) {
    const { rows } = await this.pool.query(
      `INSERT INTO users (username, password_hash, role, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, username, role, created_at`,
      [username, passwordHash, role]
    );
    return rows[0] || null;
  }

  async createSession(tokenHash, userId, expiresAtIso) {
    await this.pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
       VALUES ($1, $2, $3, NOW())`,
      [tokenHash, userId, expiresAtIso]
    );
  }

  async findSessionByTokenHash(tokenHash) {
    const { rows } = await this.pool.query(
      "SELECT token_hash, user_id, expires_at FROM sessions WHERE token_hash = $1",
      [tokenHash]
    );
    return rows[0] || null;
  }

  async deleteSession(tokenHash) {
    await this.pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  }

  async deleteExpiredSessions() {
    await this.pool.query("DELETE FROM sessions WHERE expires_at <= NOW()");
  }

  async close() {
    await this.pool.end();
  }
}

async function seedDefaultUsers(database, config) {
  const existingCount = await database.countUsers();
  if (existingCount > 0) {
    return;
  }

  const isProd = config.nodeEnv === "production";
  const adminPassword = config.seedAdminPassword || (isProd ? "" : "Admin@12345");
  const userPassword = config.seedUserPassword || (isProd ? "" : "User@12345");

  if (!adminPassword || !userPassword) {
    logger.warn(
      "No users exist and SEED_ADMIN_PASSWORD/SEED_USER_PASSWORD are unset in production."
    );
    return;
  }

  if (!config.seedAdminPassword || !config.seedUserPassword) {
    logger.warn(
      "Seeding development-only demo accounts because SEED_*_PASSWORD env vars are not set. Change before deploying."
    );
  }

  await database.createUser(config.seedAdminUsername, hashPassword(adminPassword), "admin");
  await database.createUser(config.seedUserUsername, hashPassword(userPassword), "user");
  logger.info("Initialized default admin and user accounts in PostgreSQL database.");
}

async function createDatabase(config) {
  const poolConfig = buildPoolConfig(config);
  const pool = new Pool(poolConfig);

  // Fail fast if credentials or network access are misconfigured
  await pool.query("SELECT 1");

  const database = new AppDatabase(pool);
  await database.initialize();
  await seedDefaultUsers(database, config);
  await database.deleteExpiredSessions();

  logger.info("Connected to PostgreSQL database successfully.");
  return database;
}

module.exports = {
  createDatabase,
  AppDatabase,
  buildPoolConfig,
  resolveSslOption,
};

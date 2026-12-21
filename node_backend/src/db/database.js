"use strict";

const { Pool } = require("pg");
const { hashPassword } = require("../services/passwordService");
const logger = require("../logger");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  department TEXT NOT NULL DEFAULT 'operations',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe idempotent migrations for existing V1/V2 databases
ALTER TABLE users ADD COLUMN IF NOT EXISTS department TEXT NOT NULL DEFAULT 'operations';
ALTER TABLE users ALTER COLUMN department SET DEFAULT 'operations';

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS documents (
  document_id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  file_type TEXT NOT NULL,
  department TEXT NOT NULL CHECK (department IN ('hr', 'sales', 'legal', 'finance', 'engineering', 'marketing', 'operations', 'executive')),
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public', 'internal', 'confidential')),
  allowed_roles TEXT[] NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT UNIQUE,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_documents_allowed_roles ON documents USING GIN(allowed_roles);
`;

const MIGRATE_GENERAL_DEPT_SQL = `
UPDATE users SET department = 'operations' WHERE department = 'general';
UPDATE documents SET department = 'operations' WHERE department = 'general';
UPDATE documents
  SET allowed_roles = array_remove(allowed_roles, 'general')
  WHERE 'general' = ANY(allowed_roles);
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_department_check'
  ) THEN
    ALTER TABLE documents DROP CONSTRAINT documents_department_check;
  END IF;
  ALTER TABLE documents ADD CONSTRAINT documents_department_check
    CHECK (department IN ('hr', 'sales', 'legal', 'finance', 'engineering', 'marketing', 'operations', 'executive'));
END $$;
`;

const MIGRATE_USERNAME_TO_EMAIL_SQL = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'username'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'email'
  ) THEN
    ALTER TABLE users RENAME COLUMN username TO email;
  END IF;
END $$;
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

function deriveAccessLevel(allowedRoles) {
  const set = new Set(allowedRoles || []);
  if (set.size === 0 || (set.size === 1 && set.has("admin"))) {
    return "admin_only";
  }
  if (set.has("all")) {
    return "all";
  }
  return "department";
}

function formatDocumentRow(row) {
  const allowedRoles = Array.isArray(row.allowed_roles) ? row.allowed_roles : ["admin"];
  return {
    document_id: row.document_id,
    filename: row.filename,
    file_type: row.file_type,
    department: row.department,
    sensitivity: row.sensitivity,
    allowed_roles: allowedRoles,
    access_level: deriveAccessLevel(allowedRoles),
    chunk_count: row.chunk_count,
    upload_timestamp: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    uploaded_by: row.uploaded_by,
  };
}

class AppDatabase {
  constructor(pool) {
    this.pool = pool;
  }

  async initialize() {
    await this.pool.query(MIGRATE_USERNAME_TO_EMAIL_SQL);
    await this.pool.query(SCHEMA_SQL);
    await this.pool.query(MIGRATE_GENERAL_DEPT_SQL);
  }

  async findUserByEmail(email) {
    const { rows } = await this.pool.query(
      "SELECT id, email, password_hash, role, department, created_at FROM users WHERE LOWER(email) = LOWER($1)",
      [email]
    );
    return rows[0] || null;
  }

  async findUserById(userId) {
    const { rows } = await this.pool.query(
      "SELECT id, email, role, department, created_at FROM users WHERE id = $1",
      [userId]
    );
    return rows[0] || null;
  }

  async getUserRoleById(userId) {
    const { rows } = await this.pool.query("SELECT role FROM users WHERE id = $1", [userId]);
    return rows[0] ? rows[0].role : null;
  }

  async listUsers() {
    const { rows } = await this.pool.query(
      "SELECT id, email, role, department, created_at FROM users ORDER BY id ASC"
    );
    return rows;
  }

  async updateUserDepartment(userId, department) {
    const { rows } = await this.pool.query(
      `UPDATE users
       SET department = $1
       WHERE id = $2
       RETURNING id, email, role, department, created_at`,
      [department, userId]
    );
    return rows[0] || null;
  }

  async countUsers() {
    const { rows } = await this.pool.query("SELECT COUNT(*)::int AS count FROM users");
    return rows[0] ? rows[0].count : 0;
  }

  async createUser(email, passwordHash, role, department = "operations") {
    const { rows } = await this.pool.query(
      `INSERT INTO users (email, password_hash, role, department, created_at)
       VALUES ($1, $2, $3, $4, NOW())
       RETURNING id, email, role, department, created_at`,
      [email.toLowerCase(), passwordHash, role, department]
    );
    return rows[0] || null;
  }

  async updateAdminCredentials(oldEmails, newEmail, newPasswordHash) {
    const { rows } = await this.pool.query(
      `UPDATE users
       SET email = $1, password_hash = $2
       WHERE role = 'admin' AND (LOWER(email) = ANY($3::text[]))
       RETURNING id, email, role, department`,
      [newEmail.toLowerCase(), newPasswordHash, oldEmails.map((e) => e.toLowerCase())]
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

  async upsertDocument(doc, uploadedByUserId = null) {
    const { rows } = await this.pool.query(
      `INSERT INTO documents (
         document_id, filename, file_type, department, sensitivity,
         allowed_roles, chunk_count, content_hash, uploaded_by, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10)
       ON CONFLICT (document_id) DO UPDATE SET
         department = EXCLUDED.department,
         sensitivity = EXCLUDED.sensitivity,
         allowed_roles = EXCLUDED.allowed_roles,
         chunk_count = EXCLUDED.chunk_count
       RETURNING document_id, filename, file_type, department, sensitivity,
                 allowed_roles, chunk_count, content_hash, uploaded_by, created_at`,
      [
        doc.document_id,
        doc.filename,
        doc.file_type,
        doc.department || "operations",
        doc.sensitivity || "internal",
        doc.allowed_roles || ["admin"],
        doc.chunk_count || 0,
        doc.content_hash || null,
        uploadedByUserId,
        doc.upload_timestamp || new Date().toISOString(),
      ]
    );
    return formatDocumentRow(rows[0]);
  }

  async listDocumentsForRoles(isAdmin, allowedRoles) {
    if (isAdmin) {
      const { rows } = await this.pool.query(
        `SELECT document_id, filename, file_type, department, sensitivity,
                allowed_roles, chunk_count, uploaded_by, created_at
         FROM documents
         ORDER BY created_at DESC`
      );
      return rows.map(formatDocumentRow);
    }

    const { rows } = await this.pool.query(
      `SELECT document_id, filename, file_type, department, sensitivity,
              allowed_roles, chunk_count, uploaded_by, created_at
       FROM documents
       WHERE allowed_roles && $1::text[]
       ORDER BY created_at DESC`,
      [allowedRoles]
    );
    return rows.map(formatDocumentRow);
  }

  async updateDocumentMetadata(documentId, { department, sensitivity, allowedRoles }) {
    const { rows } = await this.pool.query(
      `UPDATE documents
       SET department = $1,
           sensitivity = $2,
           allowed_roles = $3::text[]
       WHERE document_id = $4
       RETURNING document_id, filename, file_type, department, sensitivity,
                 allowed_roles, chunk_count, uploaded_by, created_at`,
      [department, sensitivity, allowedRoles, documentId]
    );
    return rows[0] ? formatDocumentRow(rows[0]) : null;
  }

  async deleteDocumentRecord(documentId) {
    const { rowCount } = await this.pool.query(
      "DELETE FROM documents WHERE document_id = $1",
      [documentId]
    );
    return rowCount > 0;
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
  const adminPassword = config.seedAdminPassword || (isProd ? "" : "admin@123");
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

  await database.createUser(config.seedAdminEmail, hashPassword(adminPassword), "admin", "operations");
  await database.createUser(config.seedUserEmail, hashPassword(userPassword), "user", "operations");
  logger.info("Initialized default admin and user accounts in PostgreSQL database.");
}

async function createDatabase(config) {
  const poolConfig = buildPoolConfig(config);
  const pool = new Pool(poolConfig);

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
  deriveAccessLevel,
};

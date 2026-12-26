"use strict";

const { Pool } = require("pg");
const { hashPassword } = require("../services/passwordService");
const logger = require("../logger");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  department TEXT NOT NULL DEFAULT 'operations',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Older databases were created without this column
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
  department TEXT NOT NULL CONSTRAINT documents_department_check CHECK (department ~ '^[a-z][a-z0-9_]{1,30}$'),
  allowed_roles TEXT[] NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT UNIQUE,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_documents_allowed_roles ON documents USING GIN(allowed_roles);

CREATE TABLE IF NOT EXISTS chat_history (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  parent_id BIGINT REFERENCES chat_history(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  insufficient_context BOOLEAN,
  sources JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_history_lookup
  ON chat_history (user_id, conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_history_conversation_id
  ON chat_history (conversation_id);
CREATE INDEX IF NOT EXISTS idx_chat_history_user_time
  ON chat_history (user_id, created_at ASC);
`;

const MIGRATE_GENERAL_DEPT_SQL = `
UPDATE users SET department = 'operations' WHERE department = 'general';
UPDATE documents SET department = 'operations' WHERE department = 'general';
UPDATE documents
  SET allowed_roles = array_remove(allowed_roles, 'general')
  WHERE 'general' = ANY(allowed_roles);
`;

const MIGRATE_LOGIN_LOCKOUT_AND_USAGE_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS usage_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  questions INTEGER NOT NULL DEFAULT 0,
  tokens BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS usage_total (
  day DATE PRIMARY KEY,
  questions INTEGER NOT NULL DEFAULT 0
);
`;

const MIGRATE_SECURITY_EVENTS_SQL = `
CREATE TABLE IF NOT EXISTS security_events (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_type TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Kept so the event still makes sense after the account is deleted
  user_email TEXT NOT NULL DEFAULT '',
  rules TEXT[] NOT NULL DEFAULT '{}',
  excerpt TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_security_events_time ON security_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_user ON security_events (user_id, event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS security_alerts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_sent_at TIMESTAMPTZ NOT NULL
);
`;

const MIGRATE_AUDIT_LOG_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action TEXT NOT NULL,
  -- No foreign key: deleting a user must not touch old entries
  actor_id INTEGER,
  actor_email TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log (created_at DESC);

CREATE OR REPLACE FUNCTION audit_log_reject_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log entries cannot be changed or deleted';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_reject_change();
`;

// Without the parent_id index, every deleted chat row scans the whole table
const MIGRATE_CHAT_RETENTION_SQL = `
CREATE INDEX IF NOT EXISTS idx_chat_history_created_at ON chat_history (created_at);
CREATE INDEX IF NOT EXISTS idx_chat_history_parent_id ON chat_history (parent_id);
`;

// The column's own UNIQUE constraint treats Raj@x.com and raj@x.com as different
const UNIQUE_EMAIL_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (LOWER(email));
`;

const UNIQUE_VIOLATION = "23505";

const MIGRATE_DROP_SENSITIVITY_SQL = `
ALTER TABLE documents DROP COLUMN IF EXISTS sensitivity;
`;

const MIGRATE_USER_NAME_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
UPDATE users
  SET name = split_part(email, '@', 1)
  WHERE BTRIM(name) = '' AND email LIKE '%@%';
`;

const MIGRATE_DYNAMIC_DEPARTMENTS_SQL = `
CREATE TABLE IF NOT EXISTS departments (
  name TEXT PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{1,30}$'),
  display_name TEXT NOT NULL,
  is_document_only BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO departments (name, display_name, is_document_only) VALUES
  ('hr', 'HR', FALSE),
  ('sales', 'Sales', FALSE),
  ('legal', 'Legal', FALSE),
  ('finance', 'Finance', FALSE),
  ('engineering', 'Engineering', FALSE),
  ('marketing', 'Marketing', FALSE),
  ('operations', 'Operations', FALSE),
  ('executive', 'Executive', TRUE)
ON CONFLICT (name) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_department_check') THEN
    ALTER TABLE documents DROP CONSTRAINT documents_department_check;
  END IF;
  ALTER TABLE documents ADD CONSTRAINT documents_department_check
    CHECK (department ~ '^[a-z][a-z0-9_]{1,30}$');

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_department_check') THEN
    ALTER TABLE users DROP CONSTRAINT users_department_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_department_check
    CHECK (department ~ '^[a-z][a-z0-9_]{1,30}$');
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
    await this.pool.query(MIGRATE_DROP_SENSITIVITY_SQL);
    await this.pool.query(MIGRATE_DYNAMIC_DEPARTMENTS_SQL);
    await this.pool.query(MIGRATE_USER_NAME_SQL);
    await this.pool.query(MIGRATE_LOGIN_LOCKOUT_AND_USAGE_SQL);
    await this.pool.query(MIGRATE_SECURITY_EVENTS_SQL);
    await this.pool.query(MIGRATE_AUDIT_LOG_SQL);
    await this.pool.query(MIGRATE_CHAT_RETENTION_SQL);
    await this._ensureUniqueEmails();
  }

  async _ensureUniqueEmails() {
    try {
      await this.pool.query(UNIQUE_EMAIL_INDEX_SQL);
    } catch (err) {
      if (!err || err.code !== UNIQUE_VIOLATION) {
        throw err;
      }
      // Don't take the app down over old data, but someone has to merge the accounts
      logger.warn("Some accounts have emails that differ only in upper/lower case. Merge them.");
    }
  }

  async findUserByEmail(email) {
    const { rows } = await this.pool.query(
      "SELECT id, name, email, password_hash, role, department, created_at FROM users WHERE LOWER(email) = LOWER($1)",
      [email]
    );
    return rows[0] || null;
  }

  /**
   * Count a login attempt and return the user, or null if the email is unknown
   * or locked. Counting before the password is checked means parallel guesses
   * can't all slip in before the lock is set. Both null cases cost one query, so
   * response time doesn't show which emails exist.
   */
  async claimLoginAttempt(email, maxAttempts, lockMs) {
    const { rows } = await this.pool.query(
      `UPDATE users
       SET failed_login_attempts = CASE WHEN locked_until IS NULL THEN failed_login_attempts + 1 ELSE 1 END,
           locked_until = CASE
             WHEN (CASE WHEN locked_until IS NULL THEN failed_login_attempts + 1 ELSE 1 END) >= $2
             THEN NOW() + $3 * INTERVAL '1 millisecond'
           END
       WHERE LOWER(email) = LOWER($1) AND (locked_until IS NULL OR locked_until <= NOW())
       RETURNING id, name, email, password_hash, role, department, created_at, failed_login_attempts`,
      [email, maxAttempts, lockMs]
    );
    return rows[0] || null;
  }

  async resetLoginAttempts(userId) {
    await this.pool.query(
      "UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1",
      [userId]
    );
  }

  /** Count one question for today (UTC). Returns false once a daily limit is reached. */
  async claimDailyQuestion(userId, maxQuestions, maxTokens) {
    const { rows } = await this.pool.query(
      `INSERT INTO usage_daily (user_id, day, questions)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET questions = usage_daily.questions + 1
       WHERE usage_daily.questions < $2 AND usage_daily.tokens < $3
       RETURNING questions`,
      [userId, maxQuestions, maxTokens]
    );
    return rows.length > 0;
  }

  /** Count one question for all accounts together. Returns today's count, or null at the limit. */
  async claimTotalQuestion(maxQuestions) {
    const { rows } = await this.pool.query(
      `INSERT INTO usage_total (day, questions)
       VALUES ((NOW() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (day) DO UPDATE SET questions = usage_total.questions + 1
       WHERE usage_total.questions < $1
       RETURNING questions`,
      [maxQuestions]
    );
    return rows[0] ? rows[0].questions : null;
  }

  async addDailyTokens(userId, tokens) {
    await this.pool.query(
      `INSERT INTO usage_daily (user_id, day, tokens)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, $2)
       ON CONFLICT (user_id, day) DO UPDATE SET tokens = usage_daily.tokens + EXCLUDED.tokens`,
      [userId, tokens]
    );
  }

  async findUserById(userId) {
    const { rows } = await this.pool.query(
      "SELECT id, name, email, role, department, created_at FROM users WHERE id = $1",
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
      "SELECT id, name, email, role, department, created_at FROM users ORDER BY id ASC"
    );
    return rows;
  }

  async updateUserByAdmin(userId, { name, email, passwordHash, department }) {
    const setClauses = [];
    const params = [];

    if (name !== undefined) {
      params.push(name);
      setClauses.push(`name = $${params.length}`);
    }
    if (email !== undefined) {
      params.push(email.toLowerCase());
      setClauses.push(`email = $${params.length}`);
    }
    if (passwordHash !== undefined) {
      params.push(passwordHash);
      setClauses.push(`password_hash = $${params.length}`);
      // A password reset by an admin also unlocks the account
      setClauses.push("failed_login_attempts = 0", "locked_until = NULL");
    }
    if (department !== undefined) {
      params.push(department);
      setClauses.push(`department = $${params.length}`);
    }
    if (setClauses.length === 0) {
      return this.findUserById(userId);
    }

    params.push(userId);
    const { rows } = await this.pool.query(
      `UPDATE users
       SET ${setClauses.join(", ")}
       WHERE id = $${params.length}
       RETURNING id, name, email, role, department, created_at`,
      params
    );
    return rows[0] || null;
  }

  async deleteUserSessions(userId) {
    await this.pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  }

  async listDepartments() {
    const { rows } = await this.pool.query(
      `SELECT
         d.name,
         d.display_name,
         d.is_document_only,
         d.created_at,
         (SELECT COUNT(*)::int FROM users u WHERE u.department = d.name) AS user_count,
         (SELECT COUNT(*)::int FROM documents doc WHERE doc.department = d.name) AS document_count,
         (SELECT COUNT(*)::int FROM documents doc WHERE d.name = ANY(doc.allowed_roles)) AS acl_ref_count
       FROM departments d
       ORDER BY d.is_document_only ASC, d.display_name ASC`
    );
    return rows;
  }

  async hasDepartment(name, { allowDocumentOnly = false } = {}) {
    const { rows } = await this.pool.query(
      allowDocumentOnly
        ? "SELECT 1 FROM departments WHERE name = $1"
        : "SELECT 1 FROM departments WHERE name = $1 AND is_document_only = FALSE",
      [name]
    );
    return rows.length > 0;
  }

  async createDepartment(name, displayName, isDocumentOnly = false) {
    const { rows } = await this.pool.query(
      `INSERT INTO departments (name, display_name, is_document_only, created_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING name, display_name, is_document_only, created_at,
                 0::int AS user_count, 0::int AS document_count, 0::int AS acl_ref_count`,
      [name, displayName, Boolean(isDocumentOnly)]
    );
    return rows[0] || null;
  }

  async getDepartmentUsage(name) {
    const { rows } = await this.pool.query(
      `SELECT
         d.name,
         d.display_name,
         d.is_document_only,
         (SELECT COUNT(*)::int FROM users u WHERE u.department = d.name) AS user_count,
         (SELECT COUNT(*)::int FROM documents doc WHERE doc.department = d.name) AS document_count,
         (SELECT COUNT(*)::int FROM documents doc WHERE d.name = ANY(doc.allowed_roles)) AS acl_ref_count
       FROM departments d
       WHERE d.name = $1`,
      [name]
    );
    return rows[0] || null;
  }

  async deleteDepartment(name) {
    const { rowCount } = await this.pool.query(
      "DELETE FROM departments WHERE name = $1",
      [name]
    );
    return rowCount > 0;
  }

  async listDocumentsUsingDepartment(name) {
    const { rows } = await this.pool.query(
      `SELECT document_id, filename, department, allowed_roles
       FROM documents
       WHERE department = $1 OR $1 = ANY(allowed_roles)`,
      [name]
    );
    return rows;
  }

  async reassignUsersDepartment(fromDept, toDept = "operations") {
    const { rowCount } = await this.pool.query(
      "UPDATE users SET department = $2 WHERE department = $1",
      [fromDept, toDept]
    );
    return rowCount;
  }

  async countUsers() {
    const { rows } = await this.pool.query("SELECT COUNT(*)::int AS count FROM users");
    return rows[0] ? rows[0].count : 0;
  }

  async createUser(email, passwordHash, role, department = "operations", name = null) {
    const cleanEmail = email.toLowerCase();
    const resolvedName =
      name && String(name).trim() ? String(name).trim() : cleanEmail.split("@")[0];
    const { rows } = await this.pool.query(
      `INSERT INTO users (name, email, password_hash, role, department, created_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       RETURNING id, name, email, role, department, created_at`,
      [resolvedName, cleanEmail, passwordHash, role, department]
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
    // Re-ingesting into Qdrant gives the same file a new document_id, so drop the old row
    if (doc.content_hash) {
      await this.pool.query(
        "DELETE FROM documents WHERE content_hash = $1 AND document_id <> $2",
        [doc.content_hash, doc.document_id]
      );
    }
    const { rows } = await this.pool.query(
      `INSERT INTO documents (
         document_id, filename, file_type, department,
         allowed_roles, chunk_count, content_hash, uploaded_by, created_at
       )
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9)
       ON CONFLICT (document_id) DO UPDATE SET
         department = EXCLUDED.department,
         allowed_roles = EXCLUDED.allowed_roles,
         chunk_count = EXCLUDED.chunk_count
       RETURNING document_id, filename, file_type, department,
                 allowed_roles, chunk_count, content_hash, uploaded_by, created_at`,
      [
        doc.document_id,
        doc.filename,
        doc.file_type,
        doc.department || "operations",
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
        `SELECT document_id, filename, file_type, department,
                allowed_roles, chunk_count, uploaded_by, created_at
         FROM documents
         ORDER BY created_at DESC`
      );
      return rows.map(formatDocumentRow);
    }

    const { rows } = await this.pool.query(
      `SELECT document_id, filename, file_type, department,
              allowed_roles, chunk_count, uploaded_by, created_at
       FROM documents
       WHERE allowed_roles && $1::text[]
       ORDER BY created_at DESC`,
      [allowedRoles]
    );
    return rows.map(formatDocumentRow);
  }

  async findDocument(documentId) {
    const { rows } = await this.pool.query(
      `SELECT document_id, filename, file_type, department,
              allowed_roles, chunk_count, uploaded_by, created_at
       FROM documents
       WHERE document_id = $1`,
      [documentId]
    );
    return rows[0] ? formatDocumentRow(rows[0]) : null;
  }

  async updateDocumentMetadata(documentId, { department, allowedRoles }) {
    const { rows } = await this.pool.query(
      `UPDATE documents
       SET department = $1,
           allowed_roles = $2::text[]
       WHERE document_id = $3
       RETURNING document_id, filename, file_type, department,
                 allowed_roles, chunk_count, uploaded_by, created_at`,
      [department, allowedRoles, documentId]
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

  async getConversationOwner(conversationId) {
    const { rows } = await this.pool.query(
      "SELECT user_id FROM chat_history WHERE conversation_id = $1 LIMIT 1",
      [conversationId]
    );
    return rows[0] ? rows[0].user_id : null;
  }

  async getRecentMessages(userId, conversationId, limit = 10, maxIdleHours = 2) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 10));
    const safeIdleHours = Math.max(1, Number(maxIdleHours) || 2);
    const { rows } = await this.pool.query(
      `SELECT role, content, created_at
       FROM chat_history
       WHERE user_id = $1 AND conversation_id = $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3`,
      [userId, conversationId, safeLimit]
    );
    if (rows.length === 0) {
      return { expired: false, messages: [] };
    }
    const latestMs = new Date(rows[0].created_at).getTime();
    const cutoffMs = Date.now() - safeIdleHours * 60 * 60 * 1000;
    if (!Number.isFinite(latestMs) || latestMs < cutoffMs) {
      return { expired: true, messages: [] };
    }
    const messages = rows
      .slice()
      .reverse()
      .map((row) => ({ role: row.role, content: row.content }));
    return { expired: false, messages };
  }

  async appendChatMessage({
    userId,
    conversationId,
    parentId = null,
    role,
    content,
    insufficientContext = null,
    sources = null,
    createdAt = null,
  }) {
    const { rows } = await this.pool.query(
      `INSERT INTO chat_history (
         user_id, conversation_id, parent_id, role, content, insufficient_context, sources, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8::timestamptz, NOW()))
       RETURNING id, user_id, conversation_id, parent_id, role, content, insufficient_context, sources, created_at`,
      [
        userId,
        conversationId,
        parentId,
        role,
        content,
        insufficientContext,
        sources !== null ? JSON.stringify(sources) : null,
        createdAt,
      ]
    );
    return rows[0] || null;
  }

  async listChatEmployees({ department = null, search = null } = {}) {
    const cleanDept = department ? String(department).trim().toLowerCase() : null;
    const cleanSearch = search ? String(search).trim() : null;
    const { rows } = await this.pool.query(
      `SELECT
         u.id,
         u.name,
         u.email,
         u.role,
         u.department,
         u.created_at,
         COUNT(c.id)::int AS message_count,
         COUNT(DISTINCT c.conversation_id)::int AS conversation_count,
         MAX(c.created_at) AS last_message_at
       FROM users u
       LEFT JOIN chat_history c ON c.user_id = u.id
       WHERE ($1::text IS NULL OR u.department = $1)
         AND (
           $2::text IS NULL
           OR LOWER(u.email) LIKE '%' || LOWER($2) || '%'
           OR LOWER(u.name) LIKE '%' || LOWER($2) || '%'
         )
       GROUP BY u.id
       ORDER BY MAX(c.created_at) DESC NULLS LAST, u.name ASC, u.email ASC`,
      [cleanDept, cleanSearch]
    );
    return rows;
  }

  async listUserChatMessages(userId, { from = null, to = null, limit = 1000 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 1000, 1000));
    const conditions = ["user_id = $1"];
    const params = [userId];

    if (from) {
      params.push(from);
      conditions.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(to);
      conditions.push(`created_at <= $${params.length}::timestamptz`);
    }

    params.push(safeLimit + 1);
    const { rows } = await this.pool.query(
      `SELECT id, user_id, conversation_id, parent_id, role, content, insufficient_context, sources, created_at
       FROM chat_history
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at ASC, id ASC
       LIMIT $${params.length}`,
      params
    );

    const truncated = rows.length > safeLimit;
    return {
      messages: truncated ? rows.slice(0, safeLimit) : rows,
      truncated,
    };
  }

  async recordSecurityEvent({
    type,
    userId,
    userEmail,
    rules = [],
    excerpt = "",
    createdAt = null,
  }) {
    await this.pool.query(
      `INSERT INTO security_events (event_type, user_id, user_email, rules, excerpt, created_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()))`,
      [type, userId, userEmail, rules, excerpt, createdAt]
    );
  }

  async countRecentSecurityEvents(userId, type, windowMs) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS count FROM security_events
       WHERE user_id = $1 AND event_type = $2
         AND created_at > NOW() - $3 * INTERVAL '1 millisecond'`,
      [userId, type, windowMs]
    );
    return rows[0].count;
  }

  /** Reserve the right to send one alert about a user. False while in the cooldown. */
  async claimSecurityAlert(userId, cooldownMs) {
    const { rows } = await this.pool.query(
      `INSERT INTO security_alerts (user_id, last_sent_at) VALUES ($1, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_sent_at = NOW()
       WHERE security_alerts.last_sent_at <= NOW() - $2 * INTERVAL '1 millisecond'
       RETURNING user_id`,
      [userId, cooldownMs]
    );
    return rows.length > 0;
  }

  async releaseSecurityAlert(userId) {
    await this.pool.query("DELETE FROM security_alerts WHERE user_id = $1", [userId]);
  }

  async listAdminEmails() {
    const { rows } = await this.pool.query(
      "SELECT email FROM users WHERE role = 'admin' ORDER BY id ASC"
    );
    return rows.map((row) => row.email);
  }

  /** Events for the dashboard: one page of rows plus counts per day over the same filters. */
  async getSecurityReport({ days, type = null, search = null, beforeId = null, limit = 50 }) {
    // Whole UTC days, so the first bar of the chart is not cut short
    const where = `
      created_at >= ((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1)) AT TIME ZONE 'UTC'
      AND ($2::text IS NULL OR event_type = $2)
      AND ($3::text IS NULL OR POSITION(LOWER($3) IN LOWER(user_email)) > 0)`;
    const filters = [days, type, search];

    const events = await this.pool.query(
      `SELECT id::text AS id, created_at, event_type, user_id, user_email, rules, excerpt
       FROM security_events
       WHERE ${where} AND ($4::bigint IS NULL OR id < $4)
       ORDER BY security_events.id DESC
       LIMIT $5`,
      [...filters, beforeId, limit + 1]
    );
    const daily = await this.pool.query(
      `SELECT TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, event_type,
              COUNT(*)::int AS count
       FROM security_events
       WHERE ${where}
       GROUP BY 1, 2
       ORDER BY 1`,
      filters
    );
    const people = await this.pool.query(
      `SELECT COUNT(DISTINCT user_email)::int AS count FROM security_events WHERE ${where}`,
      filters
    );
    return {
      events: events.rows.slice(0, limit),
      has_more: events.rows.length > limit,
      daily: daily.rows,
      user_count: people.rows[0].count,
    };
  }

  async recordAudit({ action, actorId, actorEmail, target, details, ip, createdAt = null }) {
    await this.pool.query(
      `INSERT INTO audit_log (action, actor_id, actor_email, target, details, ip, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, COALESCE($7::timestamptz, NOW()))`,
      [action, actorId, actorEmail, target, JSON.stringify(details), ip, createdAt]
    );
  }

  async listAuditLog({ days = null, action = null, search = null, beforeId = null, limit = 50 }) {
    const { rows } = await this.pool.query(
      `SELECT id::text AS id, created_at, action, actor_id, actor_email, target, details, ip
       FROM audit_log
       WHERE ($1::int IS NULL OR created_at >= NOW() - $1::int * INTERVAL '1 day')
         AND ($2::text IS NULL OR action = $2)
         AND (
           $3::text IS NULL
           OR POSITION(LOWER($3) IN LOWER(actor_email)) > 0
           OR POSITION(LOWER($3) IN LOWER(target)) > 0
         )
         AND ($4::bigint IS NULL OR id < $4)
       ORDER BY audit_log.id DESC
       LIMIT $5`,
      [days, action, search, beforeId, limit + 1]
    );
    return { entries: rows.slice(0, limit), has_more: rows.length > limit };
  }

  async deleteUserChats(userIds, olderThanHours) {
    await this.pool.query(
      `DELETE FROM chat_history
       WHERE user_id = ANY($1::int[]) AND created_at < NOW() - $2::int * INTERVAL '1 hour'`,
      [userIds, olderThanHours]
    );
  }

  async deleteOldChatMessages(days, batchSize) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM chat_history WHERE id IN (
         SELECT id FROM chat_history
         WHERE created_at < NOW() - $1::int * INTERVAL '1 day'
         ORDER BY created_at
         LIMIT $2
       )`,
      [days, batchSize]
    );
    return rowCount;
  }

  async deleteOldSecurityEvents(days, batchSize) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM security_events WHERE id IN (
         SELECT id FROM security_events
         WHERE created_at < NOW() - $1::int * INTERVAL '1 day'
         ORDER BY created_at
         LIMIT $2
       )`,
      [days, batchSize]
    );
    return rowCount;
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

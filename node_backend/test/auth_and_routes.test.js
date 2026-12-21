"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { loadConfig } = require("../src/config");
const { AppDatabase, buildPoolConfig, resolveSslOption } = require("../src/db/database");
const { createApp } = require("../src/app");
const {
  hashPassword,
  verifyPassword,
  hashSessionToken,
} = require("../src/services/passwordService");

function createFakePostgresDb(seedUsers = []) {
  const users = new Map();
  const sessions = new Map();
  const documents = new Map();
  let nextId = 1;

  for (const u of seedUsers) {
    const id = nextId++;
    users.set(id, {
      id,
      email: u.email.toLowerCase(),
      password_hash: hashPassword(u.password),
      role: u.role,
      department: u.department || "operations",
      created_at: new Date().toISOString(),
    });
  }

  return {
    async findUserByEmail(email) {
      const target = String(email || "").toLowerCase();
      for (const u of users.values()) {
        if (u.email.toLowerCase() === target) return { ...u };
      }
      return null;
    },
    async findUserById(userId) {
      const u = users.get(userId);
      return u
        ? { id: u.id, email: u.email, role: u.role, department: u.department, created_at: u.created_at }
        : null;
    },
    async getUserRoleById(userId) {
      const u = users.get(userId);
      return u ? u.role : null;
    },
    async listUsers() {
      return Array.from(users.values()).map((u) => ({
        id: u.id,
        email: u.email,
        role: u.role,
        department: u.department,
        created_at: u.created_at,
      }));
    },
    async updateUserDepartment(userId, department) {
      const u = users.get(userId);
      if (!u) return null;
      u.department = department;
      return { id: u.id, email: u.email, role: u.role, department: u.department, created_at: u.created_at };
    },
    async createUser(email, passwordHash, role, department = "operations") {
      const normalized = email.toLowerCase();
      for (const u of users.values()) {
        if (u.email.toLowerCase() === normalized) {
          const dupErr = new Error("duplicate key");
          dupErr.code = "23505";
          throw dupErr;
        }
      }
      const id = nextId++;
      const row = {
        id,
        email: normalized,
        password_hash: passwordHash,
        role,
        department,
        created_at: new Date().toISOString(),
      };
      users.set(id, row);
      return {
        id: row.id,
        email: row.email,
        role: row.role,
        department: row.department,
        created_at: row.created_at,
      };
    },
    async createSession(tokenHash, userId, expiresAt) {
      sessions.set(tokenHash, { token_hash: tokenHash, user_id: userId, expires_at: expiresAt });
    },
    async findSessionByTokenHash(tokenHash) {
      const s = sessions.get(tokenHash);
      return s ? { ...s } : null;
    },
    async deleteSession(tokenHash) {
      sessions.delete(tokenHash);
    },
    async upsertDocument(doc, uploadedBy) {
      const row = {
        document_id: doc.document_id,
        filename: doc.filename,
        file_type: doc.file_type,
        department: doc.department,
        sensitivity: doc.sensitivity,
        allowed_roles: [...doc.allowed_roles],
        chunk_count: doc.chunk_count,
        uploaded_by: uploadedBy,
        upload_timestamp: doc.upload_timestamp || new Date().toISOString(),
      };
      documents.set(doc.document_id, row);
      return row;
    },
    async listDocumentsForRoles(isAdmin, allowedRoles) {
      const list = Array.from(documents.values());
      if (isAdmin) return list;
      const set = new Set(allowedRoles);
      return list.filter((d) => d.allowed_roles.some((r) => set.has(r)));
    },
    async updateDocumentMetadata(documentId, { department, sensitivity, allowedRoles }) {
      const doc = documents.get(documentId);
      if (!doc) return null;
      doc.department = department;
      doc.sensitivity = sensitivity;
      doc.allowed_roles = [...allowedRoles];
      return { ...doc };
    },
    async deleteDocumentRecord(documentId) {
      return documents.delete(documentId);
    },
    async close() {},
  };
}

function request(server, { method = "GET", path = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      { hostname: "127.0.0.1", port: addr.port, method, path, headers },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function extractCookiePair(setCookieHeader) {
  assert.ok(setCookieHeader && setCookieHeader.length > 0, "Expected Set-Cookie header");
  return setCookieHeader[0].split(";")[0];
}

describe("passwordService", () => {
  it("hashes with unique salts and verifies safely", () => {
    const h1 = hashPassword("StrongPass!123");
    const h2 = hashPassword("StrongPass!123");
    assert.notEqual(h1, h2);
    assert.equal(verifyPassword("StrongPass!123", h1), true);
    assert.equal(verifyPassword("WrongPass", h1), false);
  });
});

describe("PostgreSQL configuration & Render SSL", () => {
  it("auto-enables SSL for Render URLs and strips sslmode query parameter", () => {
    const config = loadConfig({
      nodeEnv: "development",
      databaseUrl: "postgresql://u:p@dpg-123.oregon-postgres.render.com/appdb?sslmode=require",
      dbSsl: null,
      dbSslRejectUnauthorized: false,
      dbSslCa: "",
    });
    const poolConfig = buildPoolConfig(config);
    assert.deepEqual(poolConfig.ssl, { rejectUnauthorized: false });
    assert.equal(poolConfig.connectionString.includes("sslmode"), false);
  });

  it("supports individual DB_* fallback", () => {
    const config = loadConfig({
      nodeEnv: "development",
      databaseUrl: "",
      dbHost: "localhost",
      dbPort: 5432,
      dbName: "eki",
      dbUser: "postgres",
      dbPassword: "secret",
      dbSsl: false,
    });
    const poolConfig = buildPoolConfig(config);
    assert.equal(poolConfig.host, "localhost");
    assert.equal(poolConfig.ssl, false);
  });

  it("uses parameterized $1 queries in AppDatabase", async () => {
    const executed = [];
    const fakePool = {
      async query(sql, params) {
        executed.push({ sql, params });
        return { rows: [{ role: "admin" }] };
      },
      async end() {},
    };
    const db = new AppDatabase(fakePool);
    assert.equal(await db.getUserRoleById(42), "admin");
    assert.equal(executed[0].sql.includes("$1"), true);
    assert.deepEqual(executed[0].params, [42]);
  });

  it("enables strict certificate validation when DB_SSL_CA is provided", () => {
    const ssl = resolveSslOption({
      databaseUrl: "postgresql://u:p@dpg-1.oregon-postgres.render.com/db",
      dbHost: "",
      dbSsl: true,
      dbSslRejectUnauthorized: false,
      dbSslCa: "-----BEGIN CERT-----\\nABC\\n-----END CERT-----",
    });
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca.includes("\nABC\n"), true);
  });
});

describe("Node V2 email auth, ACL, user management, and dashboard routes", () => {
  let database;
  let server;
  let ragCalls;
  let config;

  beforeEach(() => {
    ragCalls = [];
    config = loadConfig({
      nodeEnv: "testing",
      internalApiKey: "node-test-internal-key",
      cookieSecure: false,
      seedAdminEmail: "admin@mail.com",
      seedAdminPassword: "admin@123",
      seedUserEmail: "employee@mail.com",
      seedUserPassword: "UserTestPassword!1",
    });
    database = createFakePostgresDb([
      { email: "admin@mail.com", password: "admin@123", role: "admin", department: "operations" },
      { email: "sales@mail.com", password: "UserTestPassword!1", role: "user", department: "sales" },
      { email: "hr@mail.com", password: "UserTestPassword!1", role: "user", department: "hr" },
    ]);

    const fakeRagClient = {
      async askQuestion(question, role, allowedRoles) {
        ragCalls.push({ action: "ask", question, role, allowedRoles });
        return { answer: `Answer for ${role}`, citations: [], insufficient_context: false, role };
      },
      async listDocuments(role, allowedRoles) {
        ragCalls.push({ action: "list", role, allowedRoles });
        return { documents: [] };
      },
      async uploadDocuments(files, metadata, role) {
        ragCalls.push({ action: "upload", count: files.length, metadata, role });
        return {
          results: files.map((f, i) => ({
            filename: f.originalname,
            status: "uploaded",
            document: {
              document_id: `11111111-2222-3333-4444-55555555555${i}`,
              filename: f.originalname,
              file_type: "txt",
              department: metadata.department,
              sensitivity: metadata.sensitivity,
              allowed_roles: metadata.allowedRoles,
              chunk_count: 1,
            },
            message: "Uploaded.",
          })),
          uploaded_count: files.length,
          duplicate_count: 0,
          error_count: 0,
        };
      },
      async updateDocumentMetadata(documentId, metadata, role) {
        ragCalls.push({ action: "patch", documentId, metadata, role });
        return { document_id: documentId, ...metadata };
      },
      async deleteDocument(documentId, role) {
        ragCalls.push({ action: "delete", documentId, role });
        return { document_id: documentId, deleted: true, message: "Deleted." };
      },
      async checkHealth() {
        return { status: "ok", qdrant_connected: true, collection: "test" };
      },
      async listEvalRuns(role) {
        ragCalls.push({ action: "eval_runs", role });
        return { runs: ["v2_baseline"], judge_model: "gemini-3.5-flash-lite" };
      },
      async getEvalRun(runId, role) {
        ragCalls.push({ action: "eval_get", runId, role });
        return { run_id: runId, summary: {}, items: [] };
      },
      async runEvalItem(runId, itemId, role) {
        ragCalls.push({ action: "eval_run_item", runId, itemId, role });
        return { item_id: itemId, result: {}, summary: {} };
      },
      async remarkEvalItem(runId, itemId, body, role) {
        ragCalls.push({ action: "eval_remark", runId, itemId, body, role });
        return { item_id: itemId, result: {}, summary: {} };
      },
    };

    const app = createApp({ config, database, ragClient: fakeRagClient });
    server = app.listen(0);
  });

  afterEach(async () => {
    server.close();
    await database.close();
  });

  it("handles email signup with chosen department and rejects invalid email or department", async () => {
    const signupRes = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { email: "New.Sales@mail.com", password: "StrongPassword!1", department: "sales", role: "admin" },
    });
    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.body.user.email, "new.sales@mail.com");
    assert.equal(signupRes.body.user.role, "user");
    assert.equal(signupRes.body.user.department, "sales");
    assert.deepEqual(signupRes.body.user.allowed_roles, ["all", "sales"]);

    const badEmail = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { email: "not-an-email", password: "StrongPassword!1", department: "sales" },
    });
    assert.equal(badEmail.status, 400);

    const badDept = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { email: "ok@mail.com", password: "StrongPassword!1", department: "general" },
    });
    assert.equal(badDept.status, 400);
  });

  it("isolates documents by department ACL and syncs live PATCH updates", async () => {
    await database.upsertDocument(
      {
        document_id: "doc-sales",
        filename: "sales.txt",
        file_type: "txt",
        department: "sales",
        sensitivity: "internal",
        allowed_roles: ["admin", "sales"],
        chunk_count: 2,
      },
      1
    );

    const salesLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "sales@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const salesCookie = extractCookiePair(salesLogin.headers["set-cookie"]);

    const hrLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "hr@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const hrCookie = extractCookiePair(hrLogin.headers["set-cookie"]);

    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "ADMIN@mail.com", password: "admin@123", portal: "admin" },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    assert.equal((await request(server, { method: "GET", path: "/api/documents", headers: { Cookie: salesCookie } })).body.documents.length, 1);
    assert.equal((await request(server, { method: "GET", path: "/api/documents", headers: { Cookie: hrCookie } })).body.documents.length, 0);

    await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: hrCookie },
      body: { question: "sales numbers?", role: "admin", allowed_roles: ["admin", "sales"] },
    });
    assert.equal(ragCalls[0].role, "user");
    assert.deepEqual(ragCalls[0].allowedRoles, ["all", "hr"]);

    assert.equal(
      (await request(server, {
        method: "PATCH",
        path: "/api/documents/doc-sales",
        headers: { "Content-Type": "application/json", Cookie: hrCookie },
        body: { department: "sales", sensitivity: "internal", allowed_roles: ["admin", "all"] },
      })).status,
      403
    );

    const patchRes = await request(server, {
      method: "PATCH",
      path: "/api/documents/doc-sales",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { department: "sales", sensitivity: "internal", allowed_roles: ["admin", "hr", "sales"] },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(ragCalls[1].action, "patch");
    assert.equal((await request(server, { method: "GET", path: "/api/documents", headers: { Cookie: hrCookie } })).body.documents.length, 1);
  });

  it("allows admins to list users (no password_hash) and reassign departments live", async () => {
    const hrLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "hr@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const hrCookie = extractCookiePair(hrLogin.headers["set-cookie"]);

    assert.equal((await request(server, { method: "GET", path: "/api/users", headers: { Cookie: hrCookie } })).status, 403);

    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "admin@mail.com", password: "admin@123", portal: "admin" },
    });
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    const listRes = await request(server, { method: "GET", path: "/api/users", headers: { Cookie: adminCookie } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.users.length, 3);
    assert.equal("password_hash" in listRes.body.users[0], false);

    const updRes = await request(server, {
      method: "PATCH",
      path: "/api/users/3",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { department: "legal" },
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.user.department, "legal");

    await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: hrCookie },
      body: { question: "nda?" },
    });
    assert.deepEqual(ragCalls[0].allowedRoles, ["all", "legal"]);
  });

  it("enforces login/logout session invalidation and serves all V2 HTML pages", async () => {
    const loginRes = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "sales@mail.com", password: "UserTestPassword!1" },
    });
    const cookiePair = extractCookiePair(loginRes.headers["set-cookie"]);
    const rawToken = cookiePair.split("=")[1];
    assert.equal(await database.findSessionByTokenHash(rawToken), null);
    assert.ok(await database.findSessionByTokenHash(hashSessionToken(rawToken)));

    await request(server, { method: "POST", path: "/api/auth/logout", headers: { Cookie: cookiePair } });
    assert.equal((await request(server, { method: "GET", path: "/api/auth/me", headers: { Cookie: cookiePair } })).status, 401);

    for (const [route, text] of [
      ["/employee.html", /Employee Portal/],
      ["/admin.html", /Administrator Sign In/],
      ["/index.html", /Employee Assistant/],
      ["/admin-dashboard.html", /Admin Console/],
      ["/eval.html", /Golden Dataset Testing/],
    ]) {
      const page = await request(server, { method: "GET", path: route });
      assert.equal(page.status, 200);
      assert.match(page.raw, text);
    }
  });

  it("restricts /api/eval routes to admins and validates run/score inputs", async () => {
    const empLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "hr@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const empCookie = extractCookiePair(empLogin.headers["set-cookie"]);
    assert.equal(
      (await request(server, { method: "GET", path: "/api/eval/runs", headers: { Cookie: empCookie } })).status,
      403
    );

    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "admin@mail.com", password: "admin@123", portal: "admin" },
    });
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    assert.equal(
      (await request(server, { method: "GET", path: "/api/eval/runs", headers: { Cookie: adminCookie } })).status,
      200
    );
    assert.equal(
      (await request(server, {
        method: "PATCH",
        path: "/api/eval/runs/v2_baseline/items/Q01",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: { human_score: 0.7 },
      })).status,
      400
    );
    assert.equal(
      (await request(server, {
        method: "PATCH",
        path: "/api/eval/runs/v2_baseline/items/Q01",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: { human_score: 0.5, human_note: "Missing one fact" },
      })).status,
      200
    );
  });
});

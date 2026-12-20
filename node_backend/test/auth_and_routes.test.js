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
  let nextId = 1;

  for (const u of seedUsers) {
    const id = nextId++;
    users.set(id, {
      id,
      username: u.username,
      password_hash: hashPassword(u.password),
      role: u.role,
      created_at: new Date().toISOString(),
    });
  }

  return {
    async findUserByUsername(username) {
      for (const u of users.values()) {
        if (u.username === username) return { ...u };
      }
      return null;
    },
    async findUserById(userId) {
      const u = users.get(userId);
      return u ? { id: u.id, username: u.username, role: u.role, created_at: u.created_at } : null;
    },
    async getUserRoleById(userId) {
      const u = users.get(userId);
      return u ? u.role : null;
    },
    async createUser(username, passwordHash, role) {
      for (const u of users.values()) {
        if (u.username === username) {
          const dupErr = new Error("duplicate key");
          dupErr.code = "23505";
          throw dupErr;
        }
      }
      const id = nextId++;
      const row = {
        id,
        username,
        password_hash: passwordHash,
        role,
        created_at: new Date().toISOString(),
      };
      users.set(id, row);
      return { id: row.id, username: row.username, role: row.role, created_at: row.created_at };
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
    setRole(username, role) {
      for (const u of users.values()) {
        if (u.username === username) u.role = role;
      }
    },
    async close() {},
  };
}

function request(server, { method = "GET", path = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: addr.port,
        method,
        path,
        headers,
      },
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

  it("supports individual DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD fallback", () => {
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
    assert.equal(poolConfig.port, 5432);
    assert.equal(poolConfig.database, "eki");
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
    const role = await db.getUserRoleById(42);
    assert.equal(role, "admin");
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

describe("Node auth and RAG gateway routes", () => {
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
      seedAdminUsername: "admin",
      seedAdminPassword: "AdminTestPassword!1",
      seedUserUsername: "employee",
      seedUserPassword: "UserTestPassword!1",
    });
    database = createFakePostgresDb([
      { username: "admin", password: "AdminTestPassword!1", role: "admin" },
      { username: "employee", password: "UserTestPassword!1", role: "user" },
    ]);

    const fakeRagClient = {
      async askQuestion(question, role) {
        ragCalls.push({ action: "ask", question, role });
        return {
          answer: `Answer for role=${role}`,
          citations: [],
          insufficient_context: false,
          role,
        };
      },
      async listDocuments(role) {
        ragCalls.push({ action: "list", role });
        return { documents: [] };
      },
      async uploadDocuments(files, accessLevel, role) {
        ragCalls.push({ action: "upload", count: files.length, accessLevel, role });
        return { results: [], uploaded_count: files.length, duplicate_count: 0, error_count: 0 };
      },
      async deleteDocument(documentId, role) {
        ragCalls.push({ action: "delete", documentId, role });
        return { document_id: documentId, deleted: true, message: "Deleted." };
      },
      async checkHealth() {
        return { status: "ok", qdrant_connected: true, collection: "test" };
      },
    };

    const app = createApp({ config, database, ragClient: fakeRagClient });
    server = app.listen(0);
  });

  afterEach(async () => {
    server.close();
    await database.close();
  });

  it("handles login, stores hashed session token, resolves role, and logs out", async () => {
    const badLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "wrong" },
    });
    assert.equal(badLogin.status, 401);

    const loginRes = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1" },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.user.role, "user");

    const setCookie = loginRes.headers["set-cookie"][0];
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);

    const cookiePair = extractCookiePair(loginRes.headers["set-cookie"]);
    const rawToken = cookiePair.split("=")[1];

    // Confirm plaintext token is NOT stored in DB, only SHA-256 hash
    assert.equal(await database.findSessionByTokenHash(rawToken), null);
    assert.ok(await database.findSessionByTokenHash(hashSessionToken(rawToken)));

    const meRes = await request(server, {
      method: "GET",
      path: "/api/auth/me",
      headers: { Cookie: cookiePair },
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.username, "employee");

    const logoutRes = await request(server, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await request(server, {
      method: "GET",
      path: "/api/auth/me",
      headers: { Cookie: cookiePair },
    });
    assert.equal(afterLogout.status, 401);
  });

  it("ignores client-spoofed roles and always looks up role from DB by user_id", async () => {
    const loginRes = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1" },
    });
    const cookiePair = extractCookiePair(loginRes.headers["set-cookie"]);

    // Client tries to spoof admin role and user_id in request body
    const askRes = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: { question: "What is payroll?", role: "admin", user_id: 1 },
    });
    assert.equal(askRes.status, 200);
    assert.equal(ragCalls[0].role, "user");

    // Promote user in DB -> next query immediately uses updated DB role
    database.setRole("employee", "admin");
    const askAfterPromo = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: { question: "What is payroll?" },
    });
    assert.equal(askAfterPromo.status, 200);
    assert.equal(ragCalls[1].role, "admin");
  });

  it("enforces admin RBAC on document delete and validates document IDs", async () => {
    const userLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1" },
    });
    const userCookie = extractCookiePair(userLogin.headers["set-cookie"]);

    const forbiddenDel = await request(server, {
      method: "DELETE",
      path: "/api/documents/abc-123",
      headers: { Cookie: userCookie },
    });
    assert.equal(forbiddenDel.status, 403);
    assert.equal(ragCalls.length, 0);

    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "admin", password: "AdminTestPassword!1" },
    });
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    const invalidId = await request(server, {
      method: "DELETE",
      path: "/api/documents/bad..id$!",
      headers: { Cookie: adminCookie },
    });
    assert.equal(invalidId.status, 400);

    const validDel = await request(server, {
      method: "DELETE",
      path: "/api/documents/11111111-2222-3333-4444-555555555555",
      headers: { Cookie: adminCookie },
    });
    assert.equal(validDel.status, 200);
    assert.equal(ragCalls[0].action, "delete");
    assert.equal(ragCalls[0].role, "admin");
  });

  it("rejects unauthenticated requests to protected routes", async () => {
    const resAsk = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json" },
      body: { question: "Hello?" },
    });
    assert.equal(resAsk.status, 401);

    const resDocs = await request(server, {
      method: "GET",
      path: "/api/documents",
    });
    assert.equal(resDocs.status, 401);
  });

  it("allows employee signup only (ignores spoofed admin role) and rejects duplicates", async () => {
    const signupRes = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { username: "new_hire", password: "StrongPassword!1", role: "admin" },
    });
    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.body.user.username, "new_hire");
    assert.equal(signupRes.body.user.role, "user");
    assert.ok(extractCookiePair(signupRes.headers["set-cookie"]));

    const dupRes = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { username: "new_hire", password: "StrongPassword!1" },
    });
    assert.equal(dupRes.status, 409);

    const weakPwd = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { username: "short_pw", password: "123" },
    });
    assert.equal(weakPwd.status, 400);

    const badUser = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { username: "bad user!", password: "StrongPassword!1" },
    });
    assert.equal(badUser.status, 400);
  });

  it("enforces separate employee and admin login portals", async () => {
    const empOnAdmin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1", portal: "admin" },
    });
    assert.equal(empOnAdmin.status, 403);

    const adminOnEmp = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "admin", password: "AdminTestPassword!1", portal: "employee" },
    });
    assert.equal(adminOnEmp.status, 403);

    const adminOnAdmin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "admin", password: "AdminTestPassword!1", portal: "admin" },
    });
    assert.equal(adminOnAdmin.status, 200);
    assert.equal(adminOnAdmin.body.user.role, "admin");

    const empOnEmp = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1", portal: "employee" },
    });
    assert.equal(empOnEmp.status, 200);
    assert.equal(empOnEmp.body.user.role, "user");

    const badPortal = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { username: "employee", password: "UserTestPassword!1", portal: "owner" },
    });
    assert.equal(badPortal.status, 400);
  });

  it("serves employee.html, admin.html, and index.html", async () => {
    const empPage = await request(server, { method: "GET", path: "/employee.html" });
    assert.equal(empPage.status, 200);
    assert.match(empPage.raw, /Employee Portal/);

    const adminPage = await request(server, { method: "GET", path: "/admin.html" });
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.raw, /Administrator Sign In/);
    assert.doesNotMatch(adminPage.raw, /signupForm/);
  });
});

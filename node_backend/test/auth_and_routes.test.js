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
  const departments = new Map([
    ["hr", { name: "hr", display_name: "HR", is_document_only: false, created_at: new Date().toISOString() }],
    ["sales", { name: "sales", display_name: "Sales", is_document_only: false, created_at: new Date().toISOString() }],
    ["legal", { name: "legal", display_name: "Legal", is_document_only: false, created_at: new Date().toISOString() }],
    ["finance", { name: "finance", display_name: "Finance", is_document_only: false, created_at: new Date().toISOString() }],
    ["engineering", { name: "engineering", display_name: "Engineering", is_document_only: false, created_at: new Date().toISOString() }],
    ["marketing", { name: "marketing", display_name: "Marketing", is_document_only: false, created_at: new Date().toISOString() }],
    ["operations", { name: "operations", display_name: "Operations", is_document_only: false, created_at: new Date().toISOString() }],
    ["executive", { name: "executive", display_name: "Executive", is_document_only: true, created_at: new Date().toISOString() }],
  ]);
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
    async updateUserByAdmin(userId, { email, passwordHash, department }) {
      const u = users.get(userId);
      if (!u) return null;
      if (email !== undefined) {
        const norm = email.toLowerCase();
        for (const other of users.values()) {
          if (other.id !== userId && other.email.toLowerCase() === norm) {
            const dupErr = new Error("duplicate key");
            dupErr.code = "23505";
            throw dupErr;
          }
        }
        u.email = norm;
      }
      if (passwordHash !== undefined) u.password_hash = passwordHash;
      if (department !== undefined) u.department = department;
      return { id: u.id, email: u.email, role: u.role, department: u.department, created_at: u.created_at };
    },
    async deleteUserSessions(userId) {
      for (const [hash, s] of sessions.entries()) {
        if (s.user_id === userId) sessions.delete(hash);
      }
    },
    async listDepartments() {
      return Array.from(departments.values()).map((d) => ({
        ...d,
        user_count: Array.from(users.values()).filter((u) => u.department === d.name).length,
        document_count: Array.from(documents.values()).filter((doc) => doc.department === d.name).length,
      }));
    },
    async hasDepartment(name, { allowDocumentOnly = false } = {}) {
      const d = departments.get(String(name || "").toLowerCase());
      if (!d) return false;
      return allowDocumentOnly ? true : !d.is_document_only;
    },
    async createDepartment(name, displayName, isDocumentOnly = false) {
      if (departments.has(name)) {
        const dupErr = new Error("duplicate key");
        dupErr.code = "23505";
        throw dupErr;
      }
      const row = {
        name,
        display_name: displayName,
        is_document_only: Boolean(isDocumentOnly),
        created_at: new Date().toISOString(),
        user_count: 0,
        document_count: 0,
        acl_ref_count: 0,
      };
      departments.set(name, row);
      return row;
    },
    async getDepartmentUsage(name) {
      const d = departments.get(String(name || "").toLowerCase());
      if (!d) return null;
      return {
        name: d.name,
        display_name: d.display_name,
        is_document_only: d.is_document_only,
        user_count: Array.from(users.values()).filter((u) => u.department === d.name).length,
        document_count: Array.from(documents.values()).filter((doc) => doc.department === d.name).length,
        acl_ref_count: Array.from(documents.values()).filter((doc) =>
          (doc.allowed_roles || []).includes(d.name)
        ).length,
      };
    },
    async deleteDepartment(name) {
      return departments.delete(String(name || "").toLowerCase());
    },
    async listDocumentsUsingDepartment(name) {
      const target = String(name || "").toLowerCase();
      return Array.from(documents.values()).filter(
        (doc) => doc.department === target || (doc.allowed_roles || []).includes(target)
      );
    },
    async reassignUsersDepartment(fromDept, toDept = "operations") {
      let count = 0;
      for (const u of users.values()) {
        if (u.department === fromDept) {
          u.department = toDept;
          count += 1;
        }
      }
      return count;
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
    async updateDocumentMetadata(documentId, { department, allowedRoles }) {
      const doc = documents.get(documentId);
      if (!doc) return null;
      doc.department = department;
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

  it("lets admins add departments, create users, edit email/password (revoking old session), and use new dept in ACLs", async () => {
    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "admin@mail.com", password: "admin@123", portal: "admin" },
    });
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    // Add new department "Customer Success" -> slug "customer_success"
    const deptRes = await request(server, {
      method: "POST",
      path: "/api/departments",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { name: "Customer Success" },
    });
    assert.equal(deptRes.status, 201);
    assert.equal(deptRes.body.department.name, "customer_success");

    // Non-admin cannot add departments
    const hrLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "hr@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const hrCookie = extractCookiePair(hrLogin.headers["set-cookie"]);
    assert.equal(
      (await request(server, {
        method: "POST",
        path: "/api/departments",
        headers: { "Content-Type": "application/json", Cookie: hrCookie },
        body: { name: "Security" },
      })).status,
      403
    );

    // Public list includes the new department
    const listDepts = await request(server, { method: "GET", path: "/api/departments" });
    assert.equal(listDepts.status, 200);
    assert.ok(listDepts.body.departments.some((d) => d.name === "customer_success"));

    // Create a new user assigned to customer_success
    const createRes = await request(server, {
      method: "POST",
      path: "/api/users",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { email: "cs1@mail.com", password: "InitialPassword!1", role: "user", department: "customer_success" },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.user.password_hash, undefined);
    const csUserId = createRes.body.user.id;

    // Login as new user
    const csLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "cs1@mail.com", password: "InitialPassword!1", portal: "employee" },
    });
    assert.equal(csLogin.status, 200);
    const oldCsCookie = extractCookiePair(csLogin.headers["set-cookie"]);

    // Admin edits user email + password -> old session is immediately revoked
    const editRes = await request(server, {
      method: "PATCH",
      path: `/api/users/${csUserId}`,
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { email: "cs_lead@mail.com", password: "UpdatedPassword!2", department: "customer_success" },
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.user.email, "cs_lead@mail.com");
    assert.equal(
      (await request(server, { method: "GET", path: "/api/auth/me", headers: { Cookie: oldCsCookie } })).status,
      401
    );

    // Login succeeds with updated email & password
    const newCsLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "cs_lead@mail.com", password: "UpdatedPassword!2", portal: "employee" },
    });
    assert.equal(newCsLogin.status, 200);

    // New department is immediately accepted in document ACL PATCH
    await database.upsertDocument(
      { document_id: "doc-cs", filename: "cs.txt", file_type: "txt", department: "operations", allowed_roles: ["admin", "all"], chunk_count: 1 },
      1
    );
    const aclRes = await request(server, {
      method: "PATCH",
      path: "/api/documents/doc-cs",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { department: "customer_success", allowed_roles: ["admin", "customer_success"] },
    });
    assert.equal(aclRes.status, 200);
    assert.ok(aclRes.body.document.allowed_roles.includes("customer_success"));

    // Delete guards: non-admin 403, protected 400, missing 404, in-use 409
    assert.equal(
      (await request(server, { method: "DELETE", path: "/api/departments/customer_success", headers: { Cookie: hrCookie } })).status,
      403
    );
    assert.equal(
      (await request(server, { method: "DELETE", path: "/api/departments/operations", headers: { Cookie: adminCookie } })).status,
      400
    );
    assert.equal(
      (await request(server, { method: "DELETE", path: "/api/departments/nonexistent", headers: { Cookie: adminCookie } })).status,
      404
    );
    assert.equal(
      (await request(server, { method: "DELETE", path: "/api/departments/customer_success", headers: { Cookie: adminCookie } })).status,
      409
    );

    // Force-delete reassigns users to operations & strips deleted ACL tag without leaking to operations
    const forceRes = await request(server, {
      method: "DELETE",
      path: "/api/departments/customer_success?force=true",
      headers: { Cookie: adminCookie },
    });
    assert.equal(forceRes.status, 200);
    assert.equal(forceRes.body.deleted, true);
    assert.equal(forceRes.body.reassigned_users, 1);
    assert.equal(forceRes.body.updated_documents, 1);
    const updatedDoc = (await database.listDocumentsForRoles(true, ["admin"])).find(
      (d) => d.document_id === "doc-cs"
    );
    assert.equal(updatedDoc.department, "operations");
    assert.deepEqual(updatedDoc.allowed_roles, ["admin"]);
    const updatedUser = await database.findUserById(csUserId);
    assert.equal(updatedUser.department, "operations");

    // Unused department deletes cleanly and disappears from GET /api/departments
    const tempDept = await request(server, {
      method: "POST",
      path: "/api/departments",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { name: "Temp Team" },
    });
    assert.equal(tempDept.status, 201);
    const delRes = await request(server, {
      method: "DELETE",
      path: "/api/departments/temp_team",
      headers: { Cookie: adminCookie },
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.deleted, true);
    const afterDepts = await request(server, { method: "GET", path: "/api/departments" });
    assert.ok(!afterDepts.body.departments.some((d) => d.name === "temp_team"));
  });

  it("isolates documents by department ACL and syncs live PATCH updates", async () => {
    await database.upsertDocument(
      {
        document_id: "doc-sales",
        filename: "sales.txt",
        file_type: "txt",
        department: "sales",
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
        body: { department: "sales", allowed_roles: ["admin", "all"] },
      })).status,
      403
    );

    const patchRes = await request(server, {
      method: "PATCH",
      path: "/api/documents/doc-sales",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { department: "sales", allowed_roles: ["admin", "hr", "sales"] },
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
      ["/eval.html", /Golden Dataset Review Workbench/],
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

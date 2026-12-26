"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../src/config");
const { AppDatabase, buildPoolConfig, resolveSslOption } = require("../src/db/database");
const { createApp } = require("../src/app");
const {
  hashPassword,
  verifyPassword,
  hashSessionToken,
} = require("../src/services/passwordService");
const {
  createFakePostgresDb,
  request,
  extractCookiePair,
} = require("../test-support/fakes");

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

  it("does not limit documents to the built-in departments on startup", async () => {
    const executed = [];
    const db = new AppDatabase({
      async query(sql) {
        executed.push(sql);
        return { rows: [] };
      },
    });
    await db.initialize();
    // Re-adding a fixed list fails once a document belongs to a custom department
    assert.equal(executed.some((sql) => /CHECK \(department IN/.test(sql)), false);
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
      async askQuestion(question, role, allowedRoles, history = [], traceMeta = null) {
        ragCalls.push({ action: "ask", question, role, allowedRoles, history, traceMeta });
        return { answer: `Answer for ${role}: ${question}`, citations: [], insufficient_context: false, role };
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
      body: { name: "Raj Gupta", email: "New.Sales@mail.com", password: "StrongPassword!1", department: "sales", role: "admin" },
    });
    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.body.user.name, "Raj Gupta");
    assert.equal(signupRes.body.user.email, "new.sales@mail.com");
    assert.equal(signupRes.body.user.role, "user");
    assert.equal(signupRes.body.user.department, "sales");
    assert.deepEqual(signupRes.body.user.allowed_roles, ["all", "sales"]);

    const shortName = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: { "Content-Type": "application/json" },
      body: { name: "A", email: "a@mail.com", password: "StrongPassword!1", department: "sales" },
    });
    assert.equal(shortName.status, 400);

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

  it("shortens long archived answers before sending them as history", async () => {
    const login = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "sales@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const headers = {
      "Content-Type": "application/json",
      Cookie: extractCookiePair(login.headers["set-cookie"]),
    };
    const first = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers,
      body: { question: "Q1" },
    });
    database._chatHistory[1].content = "x".repeat(5000);

    const followUp = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers,
      body: { question: "Q2", conversation_id: first.body.conversation_id },
    });
    assert.equal(followUp.status, 200);
    const { history } = ragCalls[ragCalls.length - 1];
    assert.equal(history[1].content.length, 4000);
    // The archive itself keeps the full answer
    assert.equal(database._chatHistory[1].content.length, 5000);
  });

  it("manages V4 session memory: unique UUID, parent_id linking, 10-msg cap, 2h expiry archive, and cross-user isolation", async () => {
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

    // Unauthenticated POST /api/chat/new rejected
    assert.equal((await request(server, { method: "POST", path: "/api/chat/new" })).status, 401);

    // Server generates distinct UUIDs
    const c1 = await request(server, { method: "POST", path: "/api/chat/new", headers: { Cookie: salesCookie } });
    const c2 = await request(server, { method: "POST", path: "/api/chat/new", headers: { Cookie: salesCookie } });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.notEqual(c1.body.conversation_id, c2.body.conversation_id);
    const convId = c1.body.conversation_id;

    // Ask 6 turns in same conversation (12 total rows archived permanently)
    for (let i = 1; i <= 6; i += 1) {
      const res = await request(server, {
        method: "POST",
        path: "/api/ask",
        headers: { "Content-Type": "application/json", Cookie: salesCookie },
        body: { question: `Q${i}`, conversation_id: convId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.conversation_id, convId);
      assert.equal(res.body.history_reset, false);
    }

    assert.equal(database._chatHistory.length, 12);
    // parent_id on every assistant row points to its exact preceding user row
    const firstUser = database._chatHistory[0];
    const firstAssistant = database._chatHistory[1];
    assert.equal(firstUser.role, "user");
    assert.equal(firstUser.parent_id, null);
    assert.equal(firstAssistant.role, "assistant");
    assert.equal(firstAssistant.parent_id, firstUser.id);

    // Turn 7 forwards strictly last 10 messages (5 Q&A pairs: Q2..Q6), NOT Q1, plus V5 traceMeta
    const turn7 = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: salesCookie },
      body: { question: "Q7", conversation_id: convId },
    });
    assert.equal(turn7.status, 200);
    const lastAsk = ragCalls[ragCalls.length - 1];
    const sentHistory = lastAsk.history;
    assert.equal(sentHistory.length, 10);
    assert.equal(sentHistory[0].content, "Q2");
    assert.equal(sentHistory[sentHistory.length - 2].content, "Q6");
    assert.deepEqual(lastAsk.traceMeta, { conversationId: convId, userId: "2" });

    // Cross-user isolation: HR cannot reuse Sales's conversation_id
    const crossUser = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: hrCookie },
      body: { question: "snooping?", conversation_id: convId },
    });
    assert.equal(crossUser.status, 403);

    // 2-hour idle expiry rotates conversation_id without deleting archived rows
    const oldTs = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    for (const row of database._chatHistory) {
      if (row.conversation_id === convId) row.created_at = oldTs;
    }
    const afterExpiry = await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: salesCookie },
      body: { question: "after timeout", conversation_id: convId },
    });
    assert.equal(afterExpiry.status, 200);
    assert.equal(afterExpiry.body.history_reset, true);
    assert.notEqual(afterExpiry.body.conversation_id, convId);
    assert.deepEqual(ragCalls[ragCalls.length - 1].history, []);
    // Old 14 rows stay archived + 2 new rows added = 16 total
    assert.equal(database._chatHistory.length, 16);
  });

  it("exposes admin-only employee chat log directory, search/department filters, and date-time range queries", async () => {
    const adminLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "admin@mail.com", password: "admin@123", portal: "admin" },
    });
    const adminCookie = extractCookiePair(adminLogin.headers["set-cookie"]);

    const hrLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "hr@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const hrCookie = extractCookiePair(hrLogin.headers["set-cookie"]);

    const salesLogin = await request(server, {
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: { email: "sales@mail.com", password: "UserTestPassword!1", portal: "employee" },
    });
    const salesCookie = extractCookiePair(salesLogin.headers["set-cookie"]);

    // Non-admins blocked with 403
    assert.equal(
      (await request(server, { method: "GET", path: "/api/admin/chats/employees", headers: { Cookie: hrCookie } })).status,
      403
    );
    assert.equal(
      (await request(server, { method: "GET", path: "/api/admin/chats/users/2", headers: { Cookie: hrCookie } })).status,
      403
    );

    // Seed two dated Q&A turns for sales@mail.com (userId=2)
    await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: salesCookie },
      body: { question: "Early question" },
    });
    await request(server, {
      method: "POST",
      path: "/api/ask",
      headers: { "Content-Type": "application/json", Cookie: salesCookie },
      body: { question: "Recent question" },
    });
    database._chatHistory[0].created_at = "2026-12-01T10:00:00.000Z";
    database._chatHistory[1].created_at = "2026-12-01T10:00:02.000Z";
    database._chatHistory[2].created_at = "2026-12-20T15:30:00.000Z";
    database._chatHistory[3].created_at = "2026-12-20T15:30:02.000Z";

    // Directory department & search filters
    const byDept = await request(server, {
      method: "GET",
      path: "/api/admin/chats/employees?department=sales",
      headers: { Cookie: adminCookie },
    });
    assert.equal(byDept.status, 200);
    assert.equal(byDept.body.employees.length, 1);
    assert.equal(byDept.body.employees[0].email, "sales@mail.com");
    assert.equal(byDept.body.employees[0].message_count, 4);

    const bySearch = await request(server, {
      method: "GET",
      path: "/api/admin/chats/employees?search=hr@",
      headers: { Cookie: adminCookie },
    });
    assert.equal(bySearch.status, 200);
    assert.equal(bySearch.body.employees.length, 1);
    assert.equal(bySearch.body.employees[0].email, "hr@mail.com");

    // Admin renames sales user and searches chat logs by name
    await request(server, {
      method: "PATCH",
      path: "/api/users/2",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: { name: "Priya Sharma" },
    });
    const byName = await request(server, {
      method: "GET",
      path: "/api/admin/chats/employees?search=priya",
      headers: { Cookie: adminCookie },
    });
    assert.equal(byName.status, 200);
    assert.equal(byName.body.employees.length, 1);
    assert.equal(byName.body.employees[0].name, "Priya Sharma");
    assert.equal(byName.body.employees[0].email, "sales@mail.com");

    // Date-time range filter returns strictly the matching turn
    const filtered = await request(server, {
      method: "GET",
      path: `/api/admin/chats/users/2?from=${encodeURIComponent("2026-12-15T00:00:00.000Z")}&to=${encodeURIComponent("2026-12-21T00:00:00.000Z")}`,
      headers: { Cookie: adminCookie },
    });
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.messages.length, 2);
    assert.equal(filtered.body.messages[0].role, "user");
    assert.equal(filtered.body.messages[0].content, "Recent question");
    assert.equal(filtered.body.messages[1].role, "assistant");

    // Validation & 404 guards
    assert.equal(
      (await request(server, {
        method: "GET",
        path: "/api/admin/chats/users/2?from=2026-12-25T00:00:00Z&to=2026-12-01T00:00:00Z",
        headers: { Cookie: adminCookie },
      })).status,
      400
    );
    assert.equal(
      (await request(server, {
        method: "GET",
        path: "/api/admin/chats/users/999",
        headers: { Cookie: adminCookie },
      })).status,
      404
    );

    // Page served cleanly
    const page = await request(server, { method: "GET", path: "/chat-logs.html" });
    assert.equal(page.status, 200);
    assert.match(page.raw, /Employee Chat Logs/);
  });
});

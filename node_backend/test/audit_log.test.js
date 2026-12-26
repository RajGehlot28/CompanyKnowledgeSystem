"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../src/config");
const { createApp } = require("../src/app");
const { AuditLog } = require("../src/services/auditLog");
const { RetentionJob } = require("../src/services/retention");
const { createFakePostgresDb, request, extractCookiePair } = require("../test-support/fakes");

const ADMIN = { email: "boss@corp.example", password: "Admin@12345", role: "admin" };
const ANA = { email: "ana@corp.example", password: "Ana@123456", role: "user", department: "sales" };
const DOC = {
  document_id: "d1",
  filename: "pay.txt",
  file_type: "txt",
  department: "hr",
  allowed_roles: ["admin"],
  chunk_count: 1,
};

let server;

async function start(overrides = {}) {
  const database = createFakePostgresDb([ADMIN, ANA]);
  const ragClient = {
    async updateDocumentMetadata() {},
    async deleteDocument() {
      return { deleted: true };
    },
  };
  const config = loadConfig({
    nodeEnv: "development",
    cookieSecure: false,
    smtpHost: "",
    ...overrides,
  });
  const app = createApp({ config, database, ragClient });
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return database;
}

function send(method, path, cookie = "", body = undefined) {
  return request(server, {
    method,
    path,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body,
  });
}

function login({ email, password }, portal) {
  return send("POST", "/api/auth/login", "", { email, password, portal });
}

async function cookieFor(user) {
  return extractCookiePair((await login(user)).headers["set-cookie"]);
}

function entriesFor(database, action) {
  return database._auditEntries.filter((entry) => entry.action === action);
}

describe("audit log", () => {
  afterEach(() => server.close());

  it("records sign-ins, failures, lockouts and sign-outs", async () => {
    const database = await start({ loginMaxAttempts: 2 });
    const cookie = await cookieFor(ADMIN);
    await send("POST", "/api/auth/logout", cookie);
    await login(ANA, "admin");
    await login({ ...ANA, password: "wrong-pass" });
    await login({ ...ANA, password: "wrong-pass" });
    await login({ email: "MyPassword1", password: "x" });

    const [signIn] = entriesFor(database, "login");
    assert.equal(signIn.actor_email, ADMIN.email);
    assert.ok(signIn.ip);
    assert.equal(entriesFor(database, "logout")[0].actor_email, ADMIN.email);
    assert.equal(entriesFor(database, "account_locked")[0].target, ANA.email);
    const failed = entriesFor(database, "login_failed");
    assert.deepEqual(failed.map((e) => e.details.reason).slice(0, 2), [
      "wrong_login_page",
      "wrong_credentials_or_locked",
    ]);
    // Neither the typed password nor a password typed as the email is stored
    assert.doesNotMatch(JSON.stringify(database._auditEntries), /wrong-pass|mypassword1/i);
  });

  it("records what changed on users, without passwords", async () => {
    const database = await start();
    const cookie = await cookieFor(ADMIN);
    await send("PATCH", "/api/users/2", cookie, { department: "hr", password: "NewSecret@99" });
    await send("PATCH", "/api/users/2", cookie, { department: "hr" });

    const updates = entriesFor(database, "user_updated");
    assert.equal(updates.length, 1);
    assert.equal(updates[0].target, ANA.email);
    assert.deepEqual(updates[0].details, {
      changes: { department: ["sales", "hr"] },
      password_reset: true,
    });
    assert.doesNotMatch(JSON.stringify(database._auditEntries), /NewSecret|scrypt/);
  });

  it("records document access changes, deletes and department deletes", async () => {
    const database = await start();
    const cookie = await cookieFor(ADMIN);
    await database.upsertDocument(DOC, 1);
    await send("PATCH", "/api/documents/d1", cookie, { department: "hr", allowed_roles: ["sales"] });
    await send("DELETE", "/api/departments/sales?force=true", cookie);
    await send("DELETE", "/api/documents/d1", cookie);

    const [manual, byDepartment] = entriesFor(database, "document_updated");
    assert.deepEqual(manual.details.changes, { allowed_roles: [["admin"], ["admin", "sales"]] });
    assert.deepEqual(byDepartment.details.changes, { allowed_roles: [["admin", "sales"], ["admin"]] });
    assert.equal(entriesFor(database, "department_deleted")[0].details.reassigned_users, 1);
    assert.equal(entriesFor(database, "document_deleted")[0].target, "pay.txt");
  });

  it("records when an admin opens someone's chats", async () => {
    const database = await start();
    const cookie = await cookieFor(ADMIN);
    await send("GET", "/api/admin/chats/users/2", cookie);
    assert.equal(entriesFor(database, "chats_viewed")[0].target, ANA.email);
  });

  it("is readable by admins only and has no way to change entries", async () => {
    await start();
    const admin = await cookieFor(ADMIN);
    const ana = await cookieFor(ANA);
    assert.equal((await send("GET", "/api/admin/audit")).status, 401);
    assert.equal((await send("GET", "/api/admin/audit", ana)).status, 403);
    const { status, body } = await send("GET", "/api/admin/audit?action=login&days=7", admin);
    assert.equal(status, 200);
    assert.equal(body.entries.length, 2);
    for (const query of ["days=0", "days=x", "action=nope", "before=abc", "search=a&search=b"]) {
      assert.equal((await send("GET", `/api/admin/audit?${query}`, admin)).status, 400, query);
    }
    assert.equal((await send("DELETE", "/api/admin/audit", admin)).status, 404);
  });

  it("does not fail the request when the log can't be written", async () => {
    const database = await start();
    database.recordAudit = async () => {
      throw new Error("disk full");
    };
    assert.equal((await login(ADMIN)).status, 200);
  });
});

describe("old data cleanup", () => {
  const config = { chatRetentionDays: 90, securityEventRetentionDays: 90 };
  const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  it("deletes only chats older than the limit, in batches, and records it", async () => {
    const database = createFakePostgresDb([ANA]);
    for (let i = 0; i < 2500; i += 1) {
      database._chatHistory.push({ id: i, user_id: 1, created_at: daysAgo(i < 2100 ? 91 : 89) });
    }
    const job = new RetentionJob({ database, auditLog: new AuditLog(database), config });
    await job.run();
    assert.equal(database._chatHistory.length, 400);
    assert.deepEqual(database._auditEntries[0].details, { count: 2100, older_than_days: 90 });

    await job.run();
    assert.equal(database._auditEntries.length, 1);
  });

  it("survives a database error", async () => {
    const database = createFakePostgresDb([ANA]);
    database.deleteOldChatMessages = async () => {
      throw new Error("connection lost");
    };
    await new RetentionJob({ database, auditLog: new AuditLog(database), config }).run();
  });
});

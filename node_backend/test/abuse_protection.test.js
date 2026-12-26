"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../src/config");
const { createApp } = require("../src/app");
const { secondsUntilUtcMidnight } = require("../src/middleware/rateLimits");
const { createFakePostgresDb, request, extractCookiePair } = require("../test-support/fakes");

const ADMIN = { email: "admin@mail.com", password: "Admin@12345", role: "admin" };
const ANA = { email: "ana@mail.com", password: "Ana@123456", role: "user" };
const BEN = { email: "ben@mail.com", password: "Ben@123456", role: "user" };
const JSON_HEADERS = { "Content-Type": "application/json" };

let server;

async function start(overrides = {}) {
  const database = createFakePostgresDb([ADMIN, ANA, BEN]);
  const asked = [];
  const ragClient = {
    async askQuestion(question) {
      asked.push(question);
      return { answer: "ok", citations: [], role: "user", total_tokens: 100 };
    },
    async uploadDocuments() {
      return { results: [] };
    },
  };
  const config = loadConfig({
    nodeEnv: "development",
    cookieSecure: false,
    allowedOrigins: "",
    trustProxy: 0,
    ...overrides,
  });
  const app = createApp({ config, database, ragClient });
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { database, asked };
}

function login(email, password, headers = {}) {
  return request(server, {
    method: "POST",
    path: "/api/auth/login",
    headers: { ...JSON_HEADERS, ...headers },
    body: { email, password },
  });
}

async function cookieFor(user) {
  const res = await login(user.email, user.password);
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers["set-cookie"]);
}

function ask(cookie, headers = {}) {
  return request(server, {
    method: "POST",
    path: "/api/ask",
    headers: { ...JSON_HEADERS, Cookie: cookie, ...headers },
    body: { question: "leave policy?" },
  });
}

afterEach(() => new Promise((resolve) => server.close(resolve)));

describe("login lockout", () => {
  it("locks after 5 wrong passwords, even for the right one, and unlocks later", async () => {
    const { database } = await start();
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await login(ANA.email, "wrong-password")).status, 401);
    }
    assert.equal((await login(ANA.email.toUpperCase(), ANA.password)).status, 401);
    assert.equal((await login(BEN.email, BEN.password)).status, 200);

    const ana = Array.from(database._users.values()).find((u) => u.email === ANA.email);
    ana.locked_until = Date.now() - 1;
    assert.equal((await login(ANA.email, ANA.password)).status, 200);
    assert.equal(ana.failed_login_attempts, 0);
  });

  it("starts counting again after a successful login", async () => {
    await start();
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < 4; i += 1) await login(ANA.email, "wrong-password");
      assert.equal((await login(ANA.email, ANA.password)).status, 200);
    }
  });

  it("gives the same answer for unknown, wrong and locked", async () => {
    await start({ loginMaxAttempts: 1 });
    const wrong = await login(ANA.email, "wrong-password");
    const locked = await login(ANA.email, ANA.password);
    const unknown = await login("nobody@mail.com", "wrong-password");
    for (const res of [locked, unknown]) {
      assert.equal(res.status, wrong.status);
      assert.deepEqual(res.body, wrong.body);
    }
  });

  it("keeps existing sessions and lets an admin password reset unlock the account", async () => {
    const { database } = await start({ loginMaxAttempts: 1 });
    const anaCookie = await cookieFor(ANA);
    const adminCookie = await cookieFor(ADMIN);
    await login(ANA.email, "wrong-password");
    assert.equal((await ask(anaCookie)).status, 200);

    const ana = Array.from(database._users.values()).find((u) => u.email === ANA.email);
    const res = await request(server, {
      method: "PATCH",
      path: `/api/users/${ana.id}`,
      headers: { ...JSON_HEADERS, Cookie: adminCookie },
      body: { password: "Fresh@123456" },
    });
    assert.equal(res.status, 200);
    assert.equal((await login(ANA.email, "Fresh@123456")).status, 200);
  });
});

describe("one account per email", () => {
  it("refuses an employee signup with an admin's email in any letter case", async () => {
    await start();
    const res = await request(server, {
      method: "POST",
      path: "/api/auth/signup",
      headers: JSON_HEADERS,
      body: { email: "ADMIN@Mail.com", password: "Another@123", department: "hr" },
    });
    assert.equal(res.status, 409);
  });
});

describe("question and upload limits", () => {
  it("limits questions per account, not per IP", async () => {
    const { asked } = await start({ askPerMinute: 2 });
    const ana = await cookieFor(ANA);
    const ben = await cookieFor(BEN);
    assert.equal((await ask(ana)).status, 200);
    assert.equal((await ask(ana)).status, 200);
    const blocked = await ask(ana);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal((await ask(ben)).status, 200);
    assert.equal(asked.length, 3);
  });

  it("counts a new login by the same person towards the same limit", async () => {
    await start({ askPerMinute: 1 });
    assert.equal((await ask(await cookieFor(ANA))).status, 200);
    assert.equal((await ask(await cookieFor(ANA))).status, 429);
  });

  it("stops at the daily question limit before calling the LLM", async () => {
    const { asked } = await start({ askPerDay: 1 });
    const ana = await cookieFor(ANA);
    assert.equal((await ask(ana)).status, 200);
    const blocked = await ask(ana);
    assert.equal(blocked.status, 429);
    assert.match(blocked.body.error, /today's question limit/);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal(asked.length, 1);
  });

  it("stops at the daily token limit and keeps token counts out of the reply", async () => {
    await start({ askTokensPerDay: 150 });
    const ana = await cookieFor(ANA);
    const first = await ask(ana);
    assert.equal("total_tokens" in first.body, false);
    assert.equal((await ask(ana)).status, 200);
    assert.equal((await ask(ana)).status, 429);
  });

  it("limits uploads per admin", async () => {
    await start({ uploadsPerHour: 1 });
    const admin = await cookieFor(ADMIN);
    const upload = () =>
      request(server, {
        method: "POST",
        path: "/api/documents",
        headers: { Cookie: admin, "Content-Type": "multipart/form-data; boundary=x" },
        body: "--x--\r\n",
      });
    assert.equal((await upload()).status, 400);
    assert.equal((await upload()).status, 429);
  });

  it("works out the time left in the UTC day", () => {
    assert.equal(secondsUntilUtcMidnight(new Date("2026-12-31T23:59:00Z")), 60);
  });
});

describe("cross-site requests", () => {
  it("blocks other sites and allows our own page", async () => {
    await start({ allowedOrigins: "https://kb.example.com" });
    const host = `127.0.0.1:${server.address().port}`;
    const tryOrigin = async (headers) => (await login(ANA.email, ANA.password, headers)).status;

    assert.equal(await tryOrigin({ Origin: "https://evil.example" }), 403);
    assert.equal(await tryOrigin({ Origin: "null" }), 403);
    assert.equal(await tryOrigin({ Origin: `http://${host}.evil.example` }), 403);
    assert.equal(await tryOrigin({ "Sec-Fetch-Site": "cross-site" }), 403);
    assert.equal(await tryOrigin({ "Sec-Fetch-Site": "same-site" }), 403);
    assert.equal(await tryOrigin({ Origin: `http://${host}` }), 200);
    assert.equal(await tryOrigin({ Origin: "https://kb.example.com" }), 200);
    assert.equal(await tryOrigin({}), 200);
  });

  it("requires secure cookies in production unless overridden", async () => {
    await start();
    const production = { nodeEnv: "production", internalApiKey: "k", allowInsecureCookies: false };
    assert.throws(() => loadConfig({ ...production, cookieSecure: false }), /COOKIE_SECURE/);
    assert.equal(loadConfig({ ...production, cookieSecure: true }).cookieSecure, true);
    assert.equal(
      loadConfig({ ...production, cookieSecure: false, allowInsecureCookies: true }).cookieSecure,
      false
    );
  });

  it("uses the visitor's address only behind a trusted proxy", async () => {
    const visit = (ip) =>
      request(server, { method: "POST", path: "/api/auth/logout", headers: { "X-Forwarded-For": ip } });
    await start({ trustProxy: 1, apiRequestsPerMinute: 1 });
    assert.equal((await visit("10.0.0.1")).status, 200);
    assert.equal((await visit("10.0.0.2")).status, 200);
    assert.equal((await visit("10.0.0.1")).status, 429);
  });
});

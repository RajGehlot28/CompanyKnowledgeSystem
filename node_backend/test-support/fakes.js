"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { hashPassword } = require("../src/services/passwordService");

function createFakePostgresDb(seedUsers = []) {
  const users = new Map();
  const sessions = new Map();
  const documents = new Map();
  const chatHistory = [];
  const usage = new Map();
  const securityEvents = [];
  const alerts = new Map();
  const auditEntries = [];
  let totalQuestions = 0;
  let nextChatId = 1;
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
    const email = u.email.toLowerCase();
    users.set(id, {
      id,
      name: u.name || email.split("@")[0],
      email,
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
    async claimLoginAttempt(email, maxAttempts, lockMs) {
      const u = Array.from(users.values()).find((row) => row.email === email.toLowerCase());
      if (!u || (u.locked_until && u.locked_until > Date.now())) return null;
      u.failed_login_attempts = u.locked_until ? 1 : (u.failed_login_attempts || 0) + 1;
      u.locked_until = u.failed_login_attempts >= maxAttempts ? Date.now() + lockMs : null;
      return { ...u };
    },
    async resetLoginAttempts(userId) {
      Object.assign(users.get(userId), { failed_login_attempts: 0, locked_until: null });
    },
    async claimDailyQuestion(userId, maxQuestions, maxTokens) {
      const used = usage.get(userId) || { questions: 0, tokens: 0 };
      if (used.questions >= maxQuestions || used.tokens >= maxTokens) return false;
      usage.set(userId, { ...used, questions: used.questions + 1 });
      return true;
    },
    async claimTotalQuestion(maxQuestions) {
      if (totalQuestions >= maxQuestions) return null;
      totalQuestions += 1;
      return totalQuestions;
    },
    async deleteUserChats(userIds, olderThanHours) {
      const cutoff = Date.now() - olderThanHours * 60 * 60 * 1000;
      for (const row of [...chatHistory]) {
        if (userIds.includes(row.user_id) && Date.parse(row.created_at) < cutoff) {
          chatHistory.splice(chatHistory.indexOf(row), 1);
        }
      }
    },
    async addDailyTokens(userId, tokens) {
      const used = usage.get(userId) || { questions: 0, tokens: 0 };
      usage.set(userId, { ...used, tokens: used.tokens + tokens });
    },
    async recordSecurityEvent({ type, userId, userEmail, rules = [], excerpt = "", createdAt }) {
      securityEvents.push({
        id: String(securityEvents.length + 1),
        created_at: createdAt || new Date().toISOString(),
        event_type: type,
        user_id: userId,
        user_email: userEmail,
        rules,
        excerpt,
      });
    },
    async countRecentSecurityEvents(userId, type, windowMs) {
      return securityEvents.filter(
        (e) =>
          e.user_id === userId &&
          e.event_type === type &&
          Date.parse(e.created_at) > Date.now() - windowMs
      ).length;
    },
    async claimSecurityAlert(userId, cooldownMs) {
      if (alerts.has(userId) && alerts.get(userId) > Date.now() - cooldownMs) return false;
      alerts.set(userId, Date.now());
      return true;
    },
    async releaseSecurityAlert(userId) {
      alerts.delete(userId);
    },
    async listAdminEmails() {
      return Array.from(users.values()).filter((u) => u.role === "admin").map((u) => u.email);
    },
    async getSecurityReport({ type, search }) {
      const events = securityEvents
        .filter((e) => (!type || e.event_type === type) && (!search || e.user_email.includes(search)))
        .reverse();
      const daily = new Map();
      for (const e of events) {
        const key = `${e.created_at.slice(0, 10)}|${e.event_type}`;
        daily.set(key, (daily.get(key) || 0) + 1);
      }
      return {
        events,
        has_more: false,
        daily: Array.from(daily, ([key, count]) => ({
          day: key.split("|")[0],
          event_type: key.split("|")[1],
          count,
        })),
        user_count: new Set(events.map((e) => e.user_email)).size,
      };
    },
    async recordAudit({ action, actorId, actorEmail, target, details, ip, createdAt }) {
      auditEntries.push({
        id: String(auditEntries.length + 1),
        created_at: createdAt || new Date().toISOString(),
        action,
        actor_id: actorId,
        actor_email: actorEmail,
        target,
        details,
        ip,
      });
    },
    async listAuditLog({ action = null, search = null }) {
      const entries = auditEntries
        .filter((e) => !action || e.action === action)
        .filter((e) => !search || e.actor_email.includes(search) || e.target.includes(search))
        .reverse();
      return { entries, has_more: false };
    },
    async deleteOldChatMessages(days, batchSize) {
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      const old = chatHistory.filter((row) => Date.parse(row.created_at) < cutoff).slice(0, batchSize);
      for (const row of old) chatHistory.splice(chatHistory.indexOf(row), 1);
      return old.length;
    },
    async deleteOldSecurityEvents() {
      return 0;
    },
    _auditEntries: auditEntries,
    _securityEvents: securityEvents,
    _users: users,
    _usage: usage,
    async findUserById(userId) {
      const u = users.get(userId);
      return u
        ? { id: u.id, name: u.name, email: u.email, role: u.role, department: u.department, created_at: u.created_at }
        : null;
    },
    async getUserRoleById(userId) {
      const u = users.get(userId);
      return u ? u.role : null;
    },
    async listUsers() {
      return Array.from(users.values()).map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        department: u.department,
        created_at: u.created_at,
      }));
    },
    async updateUserByAdmin(userId, { name, email, passwordHash, department }) {
      const u = users.get(userId);
      if (!u) return null;
      if (name !== undefined) u.name = name;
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
      if (passwordHash !== undefined) {
        Object.assign(u, { password_hash: passwordHash, failed_login_attempts: 0, locked_until: null });
      }
      if (department !== undefined) u.department = department;
      return { id: u.id, name: u.name, email: u.email, role: u.role, department: u.department, created_at: u.created_at };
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
      return Array.from(documents.values())
        .filter((doc) => doc.department === target || (doc.allowed_roles || []).includes(target))
        .map((doc) => ({ ...doc }));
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
    async createUser(email, passwordHash, role, department = "operations", name = null) {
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
        name: name && String(name).trim() ? String(name).trim() : normalized.split("@")[0],
        email: normalized,
        password_hash: passwordHash,
        role,
        department,
        created_at: new Date().toISOString(),
      };
      users.set(id, row);
      return {
        id: row.id,
        name: row.name,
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
    async findDocument(documentId) {
      const doc = documents.get(documentId);
      return doc ? { ...doc } : null;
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
    async getConversationOwner(conversationId) {
      const hit = chatHistory.find((row) => row.conversation_id === conversationId);
      return hit ? hit.user_id : null;
    },
    async getRecentMessages(userId, conversationId, limit = 10, maxIdleHours = 2) {
      const matching = chatHistory
        .filter((row) => row.user_id === userId && row.conversation_id === conversationId)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || b.id - a.id)
        .slice(0, limit);
      if (matching.length === 0) return { expired: false, messages: [] };
      const latestMs = new Date(matching[0].created_at).getTime();
      if (latestMs < Date.now() - maxIdleHours * 60 * 60 * 1000) {
        return { expired: true, messages: [] };
      }
      return {
        expired: false,
        messages: matching.slice().reverse().map((r) => ({ role: r.role, content: r.content })),
      };
    },
    async appendChatMessage({
      userId,
      conversationId,
      parentId = null,
      role,
      content,
      insufficientContext = null,
      sources = null,
    }) {
      const row = {
        id: nextChatId++,
        user_id: userId,
        conversation_id: conversationId,
        parent_id: parentId,
        role,
        content,
        insufficient_context: insufficientContext,
        sources,
        created_at: new Date().toISOString(),
      };
      chatHistory.push(row);
      return { ...row };
    },
    _chatHistory: chatHistory,
    async listChatEmployees({ department = null, search = null } = {}) {
      const cleanDept = department ? String(department).toLowerCase() : null;
      const cleanSearch = search ? String(search).toLowerCase() : null;
      return Array.from(users.values())
        .filter((u) => (!cleanDept || u.department === cleanDept))
        .filter(
          (u) =>
            !cleanSearch ||
            u.email.toLowerCase().includes(cleanSearch) ||
            String(u.name || "").toLowerCase().includes(cleanSearch)
        )
        .map((u) => {
          const rows = chatHistory.filter((r) => r.user_id === u.id);
          const convs = new Set(rows.map((r) => r.conversation_id));
          const latest = rows.reduce((max, r) => (!max || r.created_at > max ? r.created_at : max), null);
          return {
            id: u.id,
            name: u.name,
            email: u.email,
            role: u.role,
            department: u.department,
            created_at: u.created_at,
            message_count: rows.length,
            conversation_count: convs.size,
            last_message_at: latest,
          };
        })
        .sort((a, b) => String(b.last_message_at || "").localeCompare(String(a.last_message_at || "")) || a.email.localeCompare(b.email));
    },
    async listUserChatMessages(userId, { from = null, to = null, limit = 1000 } = {}) {
      const fromMs = from ? Date.parse(from) : null;
      const toMs = to ? Date.parse(to) : null;
      const filtered = chatHistory
        .filter((r) => r.user_id === userId)
        .filter((r) => fromMs === null || Date.parse(r.created_at) >= fromMs)
        .filter((r) => toMs === null || Date.parse(r.created_at) <= toMs)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
      return {
        messages: filtered.slice(0, limit),
        truncated: filtered.length > limit,
      };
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

module.exports = { createFakePostgresDb, request, extractCookiePair };

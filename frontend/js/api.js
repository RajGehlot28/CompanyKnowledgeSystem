"use strict";

// Reads show a thin progress bar; blocking changes also show an overlay
let barInFlight = 0;
let overlayInFlight = 0;
let overlayTimer = null;
let progressBarEl = null;
let overlayEl = null;
let labelEl = null;

// Tab-scoped sessionStorage + in-memory TTL cache + in-flight deduplication.
// Survives navigation across admin-dashboard.html <-> chat-logs.html <-> eval.html
// so switching sidebar sections is instant, while auto-clearing on tab close, logout, or 401/403.
// Note: active chat conversation_id and raw chat messages are NOT stored in sessionStorage.
const CACHE_PREFIX = "eki_cache_v1:";
const SESSION_STORED_PREFIXES = new Set([
  "current_user",
  "departments",
  "documents",
  "users",
  "chat_employees",
  "eval_runs",
  "eval_run",
]);
const CACHE_TTL_MS = {
  current_user: 5 * 60 * 1000,
  departments: 10 * 60 * 1000,
  documents: 5 * 60 * 1000,
  users: 5 * 60 * 1000,
  eval_runs: 5 * 60 * 1000,
  eval_run: 2 * 60 * 1000,
  chat_employees: 2 * 60 * 1000,
  chat_logs: 60 * 1000,
};
const memoryCache = new Map();
const inFlightCache = new Map();

function canPersistKey(key) {
  const root = key.split(":")[0];
  return SESSION_STORED_PREFIXES.has(root);
}

function readSessionCache(key) {
  if (!canPersistKey(key)) return null;
  try {
    const raw = window.sessionStorage.getItem(`${CACHE_PREFIX}${key}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSessionCache(key, entry) {
  if (!canPersistKey(key)) return;
  try {
    window.sessionStorage.setItem(`${CACHE_PREFIX}${key}`, JSON.stringify(entry));
  } catch {
    // Ignore quota/privacy mode errors and keep in-memory cache working
  }
}

function removeSessionCachePrefix(prefix = null) {
  try {
    const keys = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX)) {
        const logical = k.slice(CACHE_PREFIX.length);
        if (!prefix || logical === prefix || logical.startsWith(`${prefix}:`)) {
          keys.push(k);
        }
      }
    }
    for (const k of keys) {
      window.sessionStorage.removeItem(k);
    }
  } catch {
    // Ignore privacy mode errors
  }
}

function ensureLoaderElements() {
  if (!progressBarEl) {
    progressBarEl = document.createElement("div");
    progressBarEl.className = "api-progress-bar hidden";
    progressBarEl.setAttribute("aria-hidden", "true");
    document.body.appendChild(progressBarEl);
  }
  if (!overlayEl) {
    overlayEl = document.createElement("div");
    overlayEl.className = "api-loader-overlay hidden";
    overlayEl.setAttribute("role", "status");
    overlayEl.setAttribute("aria-live", "polite");

    const pill = document.createElement("div");
    pill.className = "api-loader-pill";

    const spinner = document.createElement("span");
    spinner.className = "api-loader-spinner";
    spinner.setAttribute("aria-hidden", "true");

    labelEl = document.createElement("span");
    labelEl.textContent = "Loading...";

    pill.appendChild(spinner);
    pill.appendChild(labelEl);
    overlayEl.appendChild(pill);
    document.body.appendChild(overlayEl);
  }
}

function beginLoader(mode, message) {
  if (mode === "silent") return;
  ensureLoaderElements();
  barInFlight += 1;
  progressBarEl.classList.remove("hidden");

  if (mode === "overlay") {
    overlayInFlight += 1;
    if (labelEl) labelEl.textContent = message || "Working...";
    // Delay overlay by 180ms so fast responses never flicker a blocking modal
    if (overlayTimer === null && overlayEl.classList.contains("hidden")) {
      overlayTimer = window.setTimeout(() => {
        overlayTimer = null;
        if (overlayInFlight > 0 && overlayEl) {
          overlayEl.classList.remove("hidden");
        }
      }, 180);
    }
  }
}

function endLoader(mode) {
  if (mode === "silent") return;
  barInFlight = Math.max(0, barInFlight - 1);
  if (barInFlight === 0 && progressBarEl) {
    progressBarEl.classList.add("hidden");
  }

  if (mode === "overlay") {
    overlayInFlight = Math.max(0, overlayInFlight - 1);
    if (overlayInFlight === 0) {
      if (overlayTimer !== null) {
        window.clearTimeout(overlayTimer);
        overlayTimer = null;
      }
      if (overlayEl) {
        overlayEl.classList.add("hidden");
      }
    }
  }
}

function cacheClear(prefix = null) {
  if (!prefix) {
    memoryCache.clear();
    removeSessionCachePrefix(null);
    return;
  }
  for (const key of Array.from(memoryCache.keys())) {
    if (key === prefix || key.startsWith(`${prefix}:`)) {
      memoryCache.delete(key);
    }
  }
  removeSessionCachePrefix(prefix);
}

function cacheGet(key) {
  let entry = memoryCache.get(key);
  if (!entry) {
    entry = readSessionCache(key);
    if (entry) memoryCache.set(key, entry);
  }
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(key);
    removeSessionCachePrefix(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value, ttlMs) {
  const entry = { value, expiresAt: Date.now() + ttlMs };
  memoryCache.set(key, entry);
  writeSessionCache(key, entry);
}

async function parseJsonSafe(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return null;
}

/**
 * mode: "bar" (slim top progress bar), "overlay" (debounced blocking pill), or "silent" (caller handles inline UI).
 */
async function apiRequest(url, options = {}, loaderMessage = "Loading...", mode = "bar") {
  beginLoader(mode, loaderMessage);
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      ...options,
    });

    const data = await parseJsonSafe(response);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        cacheClear();
      }
      const message =
        (data && (data.error || data.detail)) ||
        `Request failed with status ${response.status}.`;
      const err = new Error(message);
      err.status = response.status;
      throw err;
    }
    return data;
  } finally {
    endLoader(mode);
  }
}

function cachedGet(cacheKey, ttlMs, url, { force = false, mode = "bar", message = "Loading..." } = {}) {
  if (!force) {
    const hit = cacheGet(cacheKey);
    if (hit !== null) {
      return Promise.resolve(hit);
    }
    const existing = inFlightCache.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const req = apiRequest(url, { method: "GET" }, message, mode)
    .then((data) => {
      cacheSet(cacheKey, data, ttlMs);
      return data;
    })
    .finally(() => {
      inFlightCache.delete(cacheKey);
    });

  inFlightCache.set(cacheKey, req);
  return req;
}

function resolveMode(arg) {
  if (arg === true) return "silent";
  if (arg === "silent" || arg === "bar" || arg === "overlay") return arg;
  return "bar";
}

window.Api = {
  clearCache(prefix = null) {
    cacheClear(prefix);
  },

  peekCache(key) {
    return cacheGet(key);
  },

  getCurrentUser({ force = false, silent = false } = {}) {
    return cachedGet("current_user", CACHE_TTL_MS.current_user, "/api/auth/me", {
      force,
      mode: silent ? "silent" : "bar",
      message: "Checking session...",
    });
  },

  async login(email, password, portal) {
    cacheClear();
    const payload = { email, password };
    if (portal) payload.portal = portal;
    const data = await apiRequest(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Signing in...",
      "overlay"
    );
    if (data && data.user) {
      cacheSet("current_user", data, CACHE_TTL_MS.current_user);
    }
    return data;
  },

  getDemoInfo() {
    return apiRequest("/api/demo", { method: "GET" }, "", "silent");
  },

  async startDemo(account) {
    cacheClear();
    const data = await apiRequest(
      "/api/auth/demo",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account }),
      },
      "Opening the demo...",
      "overlay"
    );
    cacheSet("current_user", data, CACHE_TTL_MS.current_user);
    return data;
  },

  async signup(email, password, department, name = "") {
    cacheClear();
    const payload = { email, password, department };
    if (name && String(name).trim()) {
      payload.name = String(name).trim();
    }
    const data = await apiRequest(
      "/api/auth/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Creating account...",
      "overlay"
    );
    if (data && data.user) {
      cacheSet("current_user", data, CACHE_TTL_MS.current_user);
    }
    return data;
  },

  async logout() {
    try {
      return await apiRequest("/api/auth/logout", { method: "POST" }, "Signing out...", "overlay");
    } finally {
      cacheClear();
    }
  },

  listDocuments(silentOrOpts = false) {
    const opts = typeof silentOrOpts === "object" && silentOrOpts !== null ? silentOrOpts : { silent: Boolean(silentOrOpts) };
    return cachedGet("documents", CACHE_TTL_MS.documents, "/api/documents", {
      force: Boolean(opts.force),
      mode: opts.silent ? "silent" : "bar",
      message: "Loading documents...",
    });
  },

  async uploadDocuments(files, metadata) {
    const formData = new FormData();
    formData.append("department", metadata.department);
    formData.append("allowed_roles", JSON.stringify(metadata.allowed_roles));
    for (const file of files) {
      formData.append("files", file);
    }
    const data = await apiRequest(
      "/api/documents",
      { method: "POST", body: formData },
      "Uploading & indexing documents...",
      "overlay"
    );
    cacheClear("documents");
    cacheClear("departments");
    return data;
  },

  async updateDocumentMetadata(documentId, metadata) {
    const data = await apiRequest(
      `/api/documents/${encodeURIComponent(documentId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metadata),
      },
      "Saving document roles...",
      "overlay"
    );
    cacheClear("documents");
    cacheClear("departments");
    return data;
  },

  async deleteDocument(documentId) {
    const data = await apiRequest(
      `/api/documents/${encodeURIComponent(documentId)}`,
      { method: "DELETE" },
      "Deleting document...",
      "overlay"
    );
    cacheClear("documents");
    cacheClear("departments");
    return data;
  },

  listUsers(silentOrOpts = false) {
    const opts = typeof silentOrOpts === "object" && silentOrOpts !== null ? silentOrOpts : { silent: Boolean(silentOrOpts) };
    return cachedGet("users", CACHE_TTL_MS.users, "/api/users", {
      force: Boolean(opts.force),
      mode: opts.silent ? "silent" : "bar",
      message: "Loading users...",
    });
  },

  async createUser(payload) {
    const data = await apiRequest(
      "/api/users",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Creating user account...",
      "overlay"
    );
    cacheClear("users");
    cacheClear("departments");
    return data;
  },

  async updateUser(userId, payload) {
    const data = await apiRequest(
      `/api/users/${encodeURIComponent(userId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Saving user changes...",
      "overlay"
    );
    cacheClear("users");
    cacheClear("departments");
    if (data && data.reauth_required) {
      cacheClear("current_user");
    }
    return data;
  },

  updateUserDepartment(userId, department) {
    return this.updateUser(userId, { department });
  },

  listDepartments({ force = false, silent = true } = {}) {
    return cachedGet("departments", CACHE_TTL_MS.departments, "/api/departments", {
      force,
      mode: silent ? "silent" : "bar",
      message: "Loading departments...",
    });
  },

  async createDepartment(name) {
    const data = await apiRequest(
      "/api/departments",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      },
      "Adding department...",
      "overlay"
    );
    cacheClear("departments");
    return data;
  },

  async deleteDepartment(name, force = false) {
    const query = force ? "?force=true" : "";
    const data = await apiRequest(
      `/api/departments/${encodeURIComponent(name)}${query}`,
      { method: "DELETE" },
      "Deleting department...",
      "overlay"
    );
    cacheClear("departments");
    cacheClear("users");
    cacheClear("documents");
    return data;
  },

  newChat() {
    return apiRequest("/api/chat/new", { method: "POST" }, "Starting new chat...", "bar");
  },

  async askQuestion(question, conversationId = null) {
    const payload = { question };
    if (conversationId) {
      payload.conversation_id = conversationId;
    }
    const data = await apiRequest(
      "/api/ask",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Searching documents & generating answer...",
      "silent"
    );
    cacheClear("chat_employees");
    cacheClear("chat_logs");
    return data;
  },

  listChatEmployees({ department = "", search = "", force = false, silent = false } = {}) {
    const params = new URLSearchParams();
    if (department && department !== "all") params.set("department", department);
    if (search.trim()) params.set("search", search.trim());
    const qs = params.toString();
    const key = `chat_employees:${qs || "all"}`;
    const url = qs ? `/api/admin/chats/employees?${qs}` : "/api/admin/chats/employees";
    return cachedGet(key, CACHE_TTL_MS.chat_employees, url, {
      force,
      mode: silent ? "silent" : "bar",
      message: "Loading employee chats...",
    });
  },

  getUserChatLogs(userId, { from = "", to = "", force = false, silent = false } = {}) {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const qs = params.toString();
    const key = `chat_logs:${userId}:${qs || "all"}`;
    const url = qs
      ? `/api/admin/chats/users/${encodeURIComponent(userId)}?${qs}`
      : `/api/admin/chats/users/${encodeURIComponent(userId)}`;
    return cachedGet(key, CACHE_TTL_MS.chat_logs, url, {
      force,
      mode: silent ? "silent" : "bar",
      message: "Loading conversation history...",
    });
  },

  getAuditLog({ days = "", action = "", search = "", before = "" } = {}) {
    const params = new URLSearchParams();
    if (days) params.set("days", days);
    if (action) params.set("action", action);
    if (search) params.set("search", search);
    if (before) params.set("before", before);
    return apiRequest(`/api/admin/audit?${params}`, { method: "GET" }, "Loading audit log...", "bar");
  },

  // Not cached: an admin checking for attacks needs the current state
  getSecurityEvents({ days = 30, type = "", search = "", before = "" } = {}) {
    const params = new URLSearchParams({ days: String(days) });
    if (type) params.set("type", type);
    if (search) params.set("search", search);
    if (before) params.set("before", before);
    return apiRequest(
      `/api/admin/security/events?${params}`,
      { method: "GET" },
      "Loading security events...",
      "bar"
    );
  },

  listEvalRuns({ force = false } = {}) {
    return cachedGet("eval_runs", CACHE_TTL_MS.eval_runs, "/api/eval/runs", {
      force,
      mode: "bar",
      message: "Loading evaluation runs...",
    });
  },

  getEvalRun(runId, { force = false } = {}) {
    return cachedGet(
      `eval_run:${runId}`,
      CACHE_TTL_MS.eval_run,
      `/api/eval/runs/${encodeURIComponent(runId)}`,
      { force, mode: "bar", message: "Loading golden dataset..." }
    );
  },

  async runEvalItem(runId, itemId, silent = true) {
    const data = await apiRequest(
      `/api/eval/runs/${encodeURIComponent(runId)}/run-item`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item_id: itemId }),
      },
      `Evaluating ${itemId}...`,
      resolveMode(silent)
    );
    cacheClear(`eval_run:${runId}`);
    return data;
  },

  async remarkEvalItem(runId, itemId, humanScore, humanNote, silent = false) {
    const data = await apiRequest(
      `/api/eval/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ human_score: humanScore, human_note: humanNote }),
      },
      "Saving review score...",
      silent ? "silent" : "bar"
    );
    cacheClear(`eval_run:${runId}`);
    return data;
  },
};

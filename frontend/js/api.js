"use strict";

let inFlightCount = 0;
let progressBarEl = null;
let overlayEl = null;
let labelEl = null;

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

function beginLoader(message) {
  ensureLoaderElements();
  inFlightCount += 1;
  if (labelEl) labelEl.textContent = message || "Loading...";
  progressBarEl.classList.remove("hidden");
  overlayEl.classList.remove("hidden");
}

function endLoader() {
  inFlightCount = Math.max(0, inFlightCount - 1);
  if (inFlightCount === 0 && progressBarEl && overlayEl) {
    progressBarEl.classList.add("hidden");
    overlayEl.classList.add("hidden");
  }
}

async function parseJsonSafe(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return null;
}

async function apiRequest(url, options = {}, loaderMessage = "Loading...", silent = false) {
  if (!silent) beginLoader(loaderMessage);
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      ...options,
    });

    const data = await parseJsonSafe(response);
    if (!response.ok) {
      const message =
        (data && (data.error || data.detail)) ||
        `Request failed with status ${response.status}.`;
      const err = new Error(message);
      err.status = response.status;
      throw err;
    }
    return data;
  } finally {
    if (!silent) endLoader();
  }
}

window.Api = {
  getCurrentUser() {
    return apiRequest("/api/auth/me", { method: "GET" }, "Checking session...");
  },

  login(email, password, portal) {
    const payload = { email, password };
    if (portal) payload.portal = portal;
    return apiRequest(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Signing in..."
    );
  },

  signup(email, password, department) {
    return apiRequest(
      "/api/auth/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, department }),
      },
      "Creating account..."
    );
  },

  logout() {
    return apiRequest("/api/auth/logout", { method: "POST" }, "Signing out...");
  },

  listDocuments(silent = false) {
    return apiRequest("/api/documents", { method: "GET" }, "Loading documents...", silent);
  },

  uploadDocuments(files, metadata) {
    const formData = new FormData();
    formData.append("department", metadata.department);
    formData.append("allowed_roles", JSON.stringify(metadata.allowed_roles));
    for (const file of files) {
      formData.append("files", file);
    }
    return apiRequest(
      "/api/documents",
      {
        method: "POST",
        body: formData,
      },
      "Uploading & indexing documents..."
    );
  },

  updateDocumentMetadata(documentId, metadata) {
    return apiRequest(
      `/api/documents/${encodeURIComponent(documentId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metadata),
      },
      "Saving document roles..."
    );
  },

  deleteDocument(documentId) {
    return apiRequest(
      `/api/documents/${encodeURIComponent(documentId)}`,
      { method: "DELETE" },
      "Deleting document..."
    );
  },

  listUsers(silent = false) {
    return apiRequest("/api/users", { method: "GET" }, "Loading users...", silent);
  },

  createUser(payload) {
    return apiRequest(
      "/api/users",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Creating user account..."
    );
  },

  updateUser(userId, payload) {
    return apiRequest(
      `/api/users/${encodeURIComponent(userId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      "Saving user changes..."
    );
  },

  updateUserDepartment(userId, department) {
    return this.updateUser(userId, { department });
  },

  listDepartments() {
    return apiRequest("/api/departments", { method: "GET" }, "Loading departments...", true);
  },

  createDepartment(name) {
    return apiRequest(
      "/api/departments",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      },
      "Adding department..."
    );
  },

  deleteDepartment(name, force = false) {
    const query = force ? "?force=true" : "";
    return apiRequest(
      `/api/departments/${encodeURIComponent(name)}${query}`,
      { method: "DELETE" },
      "Deleting department..."
    );
  },

  askQuestion(question) {
    return apiRequest(
      "/api/ask",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
      },
      "Searching documents & generating answer..."
    );
  },

  listEvalRuns() {
    return apiRequest("/api/eval/runs", { method: "GET" }, "Loading evaluation runs...");
  },

  getEvalRun(runId) {
    return apiRequest(
      `/api/eval/runs/${encodeURIComponent(runId)}`,
      { method: "GET" },
      "Loading golden dataset..."
    );
  },

  runEvalItem(runId, itemId, silent = true) {
    return apiRequest(
      `/api/eval/runs/${encodeURIComponent(runId)}/run-item`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item_id: itemId }),
      },
      `Evaluating ${itemId}...`,
      silent
    );
  },

  remarkEvalItem(runId, itemId, humanScore, humanNote, silent = false) {
    return apiRequest(
      `/api/eval/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ human_score: humanScore, human_note: humanNote }),
      },
      "Saving review score...",
      silent
    );
  },
};

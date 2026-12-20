"use strict";

async function parseJsonSafe(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return null;
}

async function apiRequest(url, options = {}) {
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
}

window.Api = {
  getCurrentUser() {
    return apiRequest("/api/auth/me", { method: "GET" });
  },

  login(username, password, portal) {
    const payload = { username, password };
    if (portal) payload.portal = portal;
    return apiRequest("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  signup(username, password, department) {
    return apiRequest("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, department }),
    });
  },

  logout() {
    return apiRequest("/api/auth/logout", { method: "POST" });
  },

  listDocuments() {
    return apiRequest("/api/documents", { method: "GET" });
  },

  uploadDocuments(files, metadata) {
    const formData = new FormData();
    formData.append("department", metadata.department);
    formData.append("sensitivity", metadata.sensitivity);
    formData.append("allowed_roles", JSON.stringify(metadata.allowed_roles));
    for (const file of files) {
      formData.append("files", file);
    }
    return apiRequest("/api/documents", {
      method: "POST",
      body: formData,
    });
  },

  updateDocumentMetadata(documentId, metadata) {
    return apiRequest(`/api/documents/${encodeURIComponent(documentId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metadata),
    });
  },

  deleteDocument(documentId) {
    return apiRequest(`/api/documents/${encodeURIComponent(documentId)}`, {
      method: "DELETE",
    });
  },

  listUsers() {
    return apiRequest("/api/users", { method: "GET" });
  },

  updateUserDepartment(userId, department) {
    return apiRequest(`/api/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ department }),
    });
  },

  askQuestion(question) {
    return apiRequest("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
  },
};

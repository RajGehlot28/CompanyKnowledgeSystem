"use strict";

const path = require("path");

class RagServiceError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
  }
}

class RagClient {
  constructor({ baseUrl, internalApiKey, timeoutMs = 45000, fetchImpl = fetch }) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.internalApiKey = internalApiKey;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  _headers(role, allowedRoles = null, extra = {}) {
    const headers = {
      "X-Internal-API-Key": this.internalApiKey,
      ...extra,
    };
    if (role) {
      headers["X-User-Role"] = role;
    }
    if (Array.isArray(allowedRoles) && allowedRoles.length > 0) {
      headers["X-Allowed-Roles"] = allowedRoles.join(",");
    }
    return headers;
  }

  async _request(urlPath, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${urlPath}`, {
        ...options,
        signal: controller.signal,
      });

      const contentType = response.headers.get("content-type") || "";
      const body = contentType.includes("application/json") ? await response.json() : null;

      if (!response.ok) {
        const safeMessage =
          body && typeof body.detail === "string"
            ? body.detail
            : `RAG service request failed with status ${response.status}.`;
        throw new RagServiceError(safeMessage, response.status);
      }

      return body;
    } catch (err) {
      if (err instanceof RagServiceError) {
        throw err;
      }
      if (err && err.name === "AbortError") {
        throw new RagServiceError("RAG service request timed out.", 504);
      }
      throw new RagServiceError("Unable to reach the RAG service.", 503);
    } finally {
      clearTimeout(timer);
    }
  }

  async askQuestion(question, role, allowedRoles = null, history = [], traceMeta = null) {
    const payload = { question, role };
    if (Array.isArray(allowedRoles) && allowedRoles.length > 0) {
      payload.allowed_roles = allowedRoles;
    }
    if (Array.isArray(history) && history.length > 0) {
      payload.history = history;
    }
    const extraHeaders = { "Content-Type": "application/json" };
    if (traceMeta && traceMeta.conversationId) {
      extraHeaders["X-Conversation-Id"] = String(traceMeta.conversationId);
    }
    if (traceMeta && traceMeta.userId) {
      extraHeaders["X-User-Id"] = String(traceMeta.userId);
    }
    return this._request("/ask", {
      method: "POST",
      headers: this._headers(role, allowedRoles, extraHeaders),
      body: JSON.stringify(payload),
    });
  }

  async listDocuments(role, allowedRoles = null) {
    return this._request("/documents", {
      method: "GET",
      headers: this._headers(role, allowedRoles),
    });
  }

  async uploadDocuments(files, metadata, role) {
    const formData = new FormData();
    const department = metadata.department || "operations";
    const allowedRoles = Array.isArray(metadata.allowedRoles) ? metadata.allowedRoles : ["admin"];

    formData.append("department", department);
    formData.append("allowed_roles", JSON.stringify(allowedRoles));
    formData.append("access_level", allowedRoles.includes("all") ? "all" : "admin_only");

    for (const file of files) {
      const safeOriginal = path.basename(file.originalname || "document");
      const blob = new Blob([file.buffer], {
        type: file.mimetype || "application/octet-stream",
      });
      formData.append("files", blob, safeOriginal);
    }

    return this._request("/documents", {
      method: "POST",
      headers: this._headers(role),
      body: formData,
    });
  }

  async updateDocumentMetadata(documentId, metadata, role) {
    return this._request(`/documents/${encodeURIComponent(documentId)}`, {
      method: "PATCH",
      headers: this._headers(role, null, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        department: metadata.department,
        allowed_roles: metadata.allowedRoles,
      }),
    });
  }

  async deleteDocument(documentId, role) {
    return this._request(`/documents/${encodeURIComponent(documentId)}`, {
      method: "DELETE",
      headers: this._headers(role),
    });
  }

  async checkHealth() {
    return this._request("/health", {
      method: "GET",
    });
  }

  async listEvalRuns(role) {
    return this._request("/eval/runs", {
      method: "GET",
      headers: this._headers(role),
    });
  }

  async getEvalRun(runId, role) {
    return this._request(`/eval/runs/${encodeURIComponent(runId)}`, {
      method: "GET",
      headers: this._headers(role),
    });
  }

  async runEvalItem(runId, itemId, role) {
    return this._request(`/eval/runs/${encodeURIComponent(runId)}/run-item`, {
      method: "POST",
      headers: this._headers(role, null, { "Content-Type": "application/json" }),
      body: JSON.stringify({ item_id: itemId }),
    });
  }

  async remarkEvalItem(runId, itemId, body, role) {
    return this._request(
      `/eval/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        headers: this._headers(role, null, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      }
    );
  }
}

module.exports = { RagClient, RagServiceError };

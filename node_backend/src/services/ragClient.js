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

  _headers(role, extra = {}) {
    const headers = {
      "X-Internal-API-Key": this.internalApiKey,
      ...extra,
    };
    if (role) {
      headers["X-User-Role"] = role;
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

  async askQuestion(question, role) {
    return this._request("/ask", {
      method: "POST",
      headers: this._headers(role, { "Content-Type": "application/json" }),
      body: JSON.stringify({ question, role }),
    });
  }

  async listDocuments(role) {
    return this._request("/documents", {
      method: "GET",
      headers: this._headers(role),
    });
  }

  async uploadDocuments(files, accessLevel, role) {
    const formData = new FormData();
    formData.append("access_level", accessLevel);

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
}

module.exports = { RagClient, RagServiceError };

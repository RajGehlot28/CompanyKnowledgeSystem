"use strict";

// Workspace elements
const appView = document.getElementById("appView");
const logoutBtn = document.getElementById("logoutBtn");
const currentUserName = document.getElementById("currentUserName");
const currentUserRole = document.getElementById("currentUserRole");

// Document inventory elements
const refreshDocsBtn = document.getElementById("refreshDocsBtn");
const docsError = document.getElementById("docsError");
const docsLoading = document.getElementById("docsLoading");
const docsEmpty = document.getElementById("docsEmpty");
const docsTableWrapper = document.getElementById("docsTableWrapper");
const docsTableBody = document.getElementById("docsTableBody");
const actionsHeader = document.getElementById("actionsHeader");

// Q&A elements
const askForm = document.getElementById("askForm");
const questionInput = document.getElementById("questionInput");
const charCount = document.getElementById("charCount");
const askBtn = document.getElementById("askBtn");
const askError = document.getElementById("askError");
const askLoading = document.getElementById("askLoading");
const answerCard = document.getElementById("answerCard");
const askedQuestionText = document.getElementById("askedQuestionText");
const answerText = document.getElementById("answerText");
const citationsSection = document.getElementById("citationsSection");
const citationsList = document.getElementById("citationsList");

let currentUser = null;

function setHidden(el, hidden) {
  el.classList.toggle("hidden", hidden);
}

function showError(el, message) {
  el.textContent = message;
  setHidden(el, false);
}

function clearError(el) {
  el.textContent = "";
  setHidden(el, true);
}

function resetAnswerView() {
  askedQuestionText.textContent = "";
  answerText.textContent = "";
  citationsList.replaceChildren();
  answerCard.classList.remove("insufficient");
  setHidden(citationsSection, true);
  setHidden(answerCard, true);
  clearError(askError);
}

function redirectToPortal(role) {
  const target = role === "admin" ? "./admin.html" : "./employee.html";
  window.location.replace(target);
}

function showWorkspace(user) {
  currentUser = user;
  currentUserName.textContent = user.username;
  currentUserRole.textContent = user.role.toUpperCase();
  currentUserRole.classList.toggle("role-admin", user.role === "admin");

  const isAdmin = user.role === "admin";
  setHidden(actionsHeader, !isAdmin);

  setHidden(appView, false);
  loadDocuments();
}

function formatTimestamp(isoString) {
  if (!isoString) return "-";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return date.toLocaleString();
}

function renderDocuments(documents) {
  docsTableBody.replaceChildren();
  if (!documents || documents.length === 0) {
    setHidden(docsTableWrapper, true);
    setHidden(docsEmpty, false);
    return;
  }

  const isAdmin = currentUser && currentUser.role === "admin";

  for (const doc of documents) {
    const tr = document.createElement("tr");

    const nameCell = document.createElement("td");
    nameCell.className = "filename-cell";
    nameCell.textContent = doc.filename;
    tr.appendChild(nameCell);

    const typeCell = document.createElement("td");
    typeCell.textContent = (doc.file_type || "").toUpperCase();
    tr.appendChild(typeCell);

    const accessCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `access-pill access-${doc.access_level === "admin_only" ? "admin_only" : "all"}`;
    badge.textContent = doc.access_level === "admin_only" ? "Admin Only" : "All Users";
    accessCell.appendChild(badge);
    tr.appendChild(accessCell);

    const chunksCell = document.createElement("td");
    chunksCell.textContent = String(doc.chunk_count ?? 0);
    tr.appendChild(chunksCell);

    const dateCell = document.createElement("td");
    dateCell.textContent = formatTimestamp(doc.upload_timestamp);
    tr.appendChild(dateCell);

    if (isAdmin) {
      const actionCell = document.createElement("td");
      actionCell.className = "col-actions";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger btn-sm";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => handleDeleteDocument(doc.document_id, doc.filename, delBtn));
      actionCell.appendChild(delBtn);
      tr.appendChild(actionCell);
    }

    docsTableBody.appendChild(tr);
  }

  setHidden(docsEmpty, true);
  setHidden(docsTableWrapper, false);
}

async function loadDocuments() {
  clearError(docsError);
  setHidden(docsLoading, false);
  setHidden(docsEmpty, true);
  setHidden(docsTableWrapper, true);

  try {
    const data = await window.Api.listDocuments();
    renderDocuments(data.documents || []);
  } catch (err) {
    if (err.status === 401) {
      redirectToPortal(currentUser && currentUser.role);
      return;
    }
    showError(docsError, err.message || "Failed to load documents.");
  } finally {
    setHidden(docsLoading, true);
  }
}

async function handleDeleteDocument(documentId, filename, buttonEl) {
  const confirmed = window.confirm(`Delete "${filename}" and all of its vector embeddings?`);
  if (!confirmed) return;

  clearError(docsError);
  buttonEl.disabled = true;

  try {
    await window.Api.deleteDocument(documentId);
    await loadDocuments();
  } catch (err) {
    if (err.status === 401) {
      redirectToPortal(currentUser && currentUser.role);
      return;
    }
    showError(docsError, err.message || "Failed to delete document.");
    buttonEl.disabled = false;
  }
}

function renderAnswer(question, data) {
  askedQuestionText.textContent = question;
  answerText.textContent = data.answer || "";
  answerCard.classList.toggle("insufficient", Boolean(data.insufficient_context));

  citationsList.replaceChildren();
  const citations = Array.isArray(data.citations) ? data.citations : [];

  if (citations.length > 0 && !data.insufficient_context) {
    for (const cite of citations) {
      const li = document.createElement("li");
      li.className = "citation-item";

      const head = document.createElement("div");
      head.className = "citation-head";

      const name = document.createElement("span");
      name.className = "citation-name";
      name.textContent = cite.filename || "unknown";
      head.appendChild(name);

      const meta = document.createElement("span");
      meta.className = "citation-meta";
      const pageLabel =
        Array.isArray(cite.pages) && cite.pages.length > 0
          ? `Page ${cite.pages.join(", ")} · `
          : "";
      const scorePct = typeof cite.score === "number" ? `${Math.round(cite.score * 100)}% match` : "";
      meta.textContent = `${pageLabel}${scorePct}`;
      head.appendChild(meta);

      const excerpt = document.createElement("p");
      excerpt.className = "citation-excerpt";
      excerpt.textContent = cite.excerpt || "";

      li.appendChild(head);
      li.appendChild(excerpt);
      citationsList.appendChild(li);
    }
    setHidden(citationsSection, false);
  } else {
    setHidden(citationsSection, true);
  }

  setHidden(answerCard, false);
}

// Event listeners
logoutBtn.addEventListener("click", async () => {
  const role = currentUser && currentUser.role;
  logoutBtn.disabled = true;
  try {
    await window.Api.logout();
  } finally {
    redirectToPortal(role);
  }
});

refreshDocsBtn.addEventListener("click", () => {
  loadDocuments();
});

questionInput.addEventListener("input", () => {
  charCount.textContent = `${questionInput.value.length} / 2000`;
});

askForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) {
    showError(askError, "Please enter a question.");
    return;
  }

  // Clear previous result so every question is visibly independent and stateless
  resetAnswerView();
  askBtn.disabled = true;
  setHidden(askLoading, false);

  try {
    const data = await window.Api.askQuestion(question);
    renderAnswer(question, data);
  } catch (err) {
    if (err.status === 401) {
      redirectToPortal(currentUser && currentUser.role);
      return;
    }
    showError(askError, err.message || "Failed to generate an answer.");
  } finally {
    askBtn.disabled = false;
    setHidden(askLoading, true);
  }
});

// Initialize session on page load
async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser();
    showWorkspace(data.user);
  } catch {
    redirectToPortal("user");
  }
}

bootstrap();

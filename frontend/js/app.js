"use strict";

const appView = document.getElementById("appView");
const userAvatar = document.getElementById("userAvatar");
const currentUserName = document.getElementById("currentUserName");
const currentUserRole = document.getElementById("currentUserRole");
const currentUserDept = document.getElementById("currentUserDept");
const logoutBtn = document.getElementById("logoutBtn");

const docsSubtitle = document.getElementById("docsSubtitle");
const docSearchInput = document.getElementById("docSearchInput");
const refreshDocsBtn = document.getElementById("refreshDocsBtn");
const docsError = document.getElementById("docsError");
const docsLoading = document.getElementById("docsLoading");
const docsEmpty = document.getElementById("docsEmpty");
const docsTableWrapper = document.getElementById("docsTableWrapper");
const docsTableBody = document.getElementById("docsTableBody");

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

let allDocuments = [];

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

function makeBadge(text, className) {
  const span = document.createElement("span");
  span.className = `badge ${className}`;
  span.textContent = text;
  return span;
}

function initialsFor(name) {
  const clean = String(name || "U").trim();
  return clean.slice(0, 2).toUpperCase();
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

function renderDocuments() {
  const query = docSearchInput.value.trim().toLowerCase();
  const filtered = allDocuments.filter((doc) => {
    if (!query) return true;
    return (
      String(doc.filename || "").toLowerCase().includes(query) ||
      String(doc.department || "").toLowerCase().includes(query) ||
      String(doc.sensitivity || "").toLowerCase().includes(query)
    );
  });

  docsTableBody.replaceChildren();
  if (filtered.length === 0) {
    setHidden(docsTableWrapper, true);
    setHidden(docsEmpty, false);
    return;
  }

  for (const doc of filtered) {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    nameTd.className = "filename-cell";
    nameTd.textContent = doc.filename;
    tr.appendChild(nameTd);

    const deptTd = document.createElement("td");
    const dept = String(doc.department || "general").toLowerCase();
    deptTd.appendChild(makeBadge(dept.toUpperCase(), `badge-dept-${dept}`));
    tr.appendChild(deptTd);

    const sensTd = document.createElement("td");
    const sens = String(doc.sensitivity || "internal").toLowerCase();
    sensTd.appendChild(makeBadge(sens.toUpperCase(), `badge-sens-${sens}`));
    tr.appendChild(sensTd);

    const typeTd = document.createElement("td");
    typeTd.textContent = String(doc.file_type || "").toUpperCase();
    tr.appendChild(typeTd);

    const chunksTd = document.createElement("td");
    chunksTd.textContent = String(doc.chunk_count ?? 0);
    tr.appendChild(chunksTd);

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
    allDocuments = Array.isArray(data.documents) ? data.documents : [];
    renderDocuments();
  } catch (err) {
    if (err.status === 401) {
      window.location.replace("./employee.html");
      return;
    }
    showError(docsError, err.message || "Failed to load authorized documents.");
  } finally {
    setHidden(docsLoading, true);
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

      const titleGroup = document.createElement("div");
      titleGroup.className = "citation-title-group";

      const name = document.createElement("span");
      name.className = "citation-name";
      name.textContent = cite.filename || "unknown";
      titleGroup.appendChild(name);

      if (cite.department) {
        const dept = String(cite.department).toLowerCase();
        titleGroup.appendChild(makeBadge(dept.toUpperCase(), `badge-dept-${dept}`));
      }
      head.appendChild(titleGroup);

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

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  try {
    await window.Api.logout();
  } finally {
    window.location.replace("./employee.html");
  }
});

refreshDocsBtn.addEventListener("click", () => {
  loadDocuments();
});

docSearchInput.addEventListener("input", () => {
  renderDocuments();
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

  resetAnswerView();
  askBtn.disabled = true;
  setHidden(askLoading, false);

  try {
    const data = await window.Api.askQuestion(question);
    renderAnswer(question, data);
  } catch (err) {
    if (err.status === 401) {
      window.location.replace("./employee.html");
      return;
    }
    showError(askError, err.message || "Failed to generate an answer.");
  } finally {
    askBtn.disabled = false;
    setHidden(askLoading, true);
  }
});

async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser();
    const user = data.user;
    if (user.role === "admin") {
      window.location.replace("./admin-dashboard.html");
      return;
    }

    const dept = String(user.department || "general").toLowerCase();
    userAvatar.textContent = initialsFor(user.username);
    currentUserName.textContent = user.username;
    currentUserRole.textContent = "EMPLOYEE";
    currentUserDept.textContent = dept.toUpperCase();
    currentUserDept.className = `badge badge-dept-${dept}`;
    docsSubtitle.textContent = `Showing company-wide documents and ${dept.toUpperCase()} department records.`;

    setHidden(appView, false);
    await loadDocuments();
  } catch {
    window.location.replace("./employee.html");
  }
}

bootstrap();

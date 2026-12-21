"use strict";

const appView = document.getElementById("appView");
const userAvatar = document.getElementById("userAvatar");
const currentUserName = document.getElementById("currentUserName");
const currentUserRole = document.getElementById("currentUserRole");
const currentUserDept = document.getElementById("currentUserDept");
const chatSubtitle = document.getElementById("chatSubtitle");
const logoutBtn = document.getElementById("logoutBtn");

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
  return String(name || "U").trim().slice(0, 2).toUpperCase();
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

    const dept = String(user.department || "operations").toLowerCase();
    userAvatar.textContent = initialsFor(user.email);
    currentUserName.textContent = user.email;
    currentUserRole.textContent = "EMPLOYEE";
    currentUserDept.textContent = dept.toUpperCase();
    currentUserDept.className = `badge badge-dept-${dept}`;
    chatSubtitle.textContent =
      `Answers are grounded strictly in company-wide and ${dept.toUpperCase()} documents. Each question is independent.`;

    setHidden(appView, false);
    questionInput.focus();
  } catch {
    window.location.replace("./employee.html");
  }
}

bootstrap();

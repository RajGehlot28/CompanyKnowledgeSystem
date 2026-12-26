"use strict";

const appView = document.getElementById("appView");
const userAvatar = document.getElementById("userAvatar");
const currentUserName = document.getElementById("currentUserName");
const currentUserEmail = document.getElementById("currentUserEmail");
const currentUserRole = document.getElementById("currentUserRole");
const currentUserDept = document.getElementById("currentUserDept");
const chatSubtitle = document.getElementById("chatSubtitle");
const logoutBtn = document.getElementById("logoutBtn");

const newChatBtn = document.getElementById("newChatBtn");
const chatResetNotice = document.getElementById("chatResetNotice");
const chatWelcome = document.getElementById("chatWelcome");
const chatThread = document.getElementById("chatThread");

const askForm = document.getElementById("askForm");
const questionInput = document.getElementById("questionInput");
const charCount = document.getElementById("charCount");
const askBtn = document.getElementById("askBtn");
const askError = document.getElementById("askError");
const askLoading = document.getElementById("askLoading");

// Active conversation_id lives in JS memory only so page reload always starts a fresh session
let activeConversationId = null;

const { setHidden, buildUserBubble, buildAssistantBubble, bindChatComposer } = window.Ui;

function showError(el, message) {
  el.textContent = message;
  setHidden(el, false);
}

function clearError(el) {
  el.textContent = "";
  setHidden(el, true);
}

function initialsFor(name) {
  return String(name || "U").trim().slice(0, 2).toUpperCase();
}

function clearThreadView() {
  chatThread.replaceChildren();
  setHidden(chatThread, true);
  setHidden(chatWelcome, false);
  clearError(askError);
}

function appendChatTurn(question, data) {
  setHidden(chatWelcome, true);
  const turn = document.createElement("article");
  turn.className = "chat-turn";

  // Employee view strictly hides source filenames/citations and shows only the clean answer
  turn.appendChild(buildUserBubble("You", question));
  turn.appendChild(buildAssistantBubble(data.answer || "", Boolean(data.insufficient_context)));
  chatThread.appendChild(turn);
  setHidden(chatThread, false);
  chatThread.scrollTop = chatThread.scrollHeight;
}

bindChatComposer({
  welcomeEl: chatWelcome,
  inputEl: questionInput,
  charCountEl: charCount,
  formEl: askForm,
  submitBtn: askBtn,
});

newChatBtn.addEventListener("click", async () => {
  newChatBtn.disabled = true;
  newChatBtn.classList.add("is-loading");
  clearError(askError);
  setHidden(chatResetNotice, true);
  try {
    const data = await window.Api.newChat();
    activeConversationId = data && data.conversation_id ? data.conversation_id : null;
    clearThreadView();
    questionInput.value = "";
    charCount.textContent = "0 / 2000";
    questionInput.focus();
  } catch (err) {
    if (err.status === 401) {
      window.location.replace("./employee.html");
      return;
    }
    showError(askError, err.message || "Could not start a new chat.");
  } finally {
    newChatBtn.disabled = false;
    newChatBtn.classList.remove("is-loading");
  }
});

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  logoutBtn.classList.add("is-loading");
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

  clearError(askError);
  setHidden(chatResetNotice, true);
  askBtn.disabled = true;
  askBtn.classList.add("is-loading");
  newChatBtn.disabled = true;
  setHidden(askLoading, false);

  try {
    const data = await window.Api.askQuestion(question, activeConversationId);
    if (data.history_reset) {
      clearThreadView();
      setHidden(chatResetNotice, false);
    }
    if (data.conversation_id) {
      activeConversationId = data.conversation_id;
    }
    appendChatTurn(question, data);
    questionInput.value = "";
    charCount.textContent = "0 / 2000";
    questionInput.focus();
  } catch (err) {
    if (err.status === 401) {
      window.location.replace("./employee.html");
      return;
    }
    showError(askError, err.message || "Failed to generate an answer.");
  } finally {
    askBtn.disabled = false;
    askBtn.classList.remove("is-loading");
    newChatBtn.disabled = false;
    setHidden(askLoading, true);
  }
});

async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser({ silent: false });
    const user = data.user;
    if (user.role === "admin") {
      window.location.replace("./admin-dashboard.html");
      return;
    }

    const dept = String(user.department || "operations").toLowerCase();
    const displayName = (user.name && String(user.name).trim()) || String(user.email || "U").split("@")[0];
    userAvatar.textContent = initialsFor(displayName);
    currentUserName.textContent = displayName;
    if (currentUserEmail) currentUserEmail.textContent = user.email || "";
    currentUserRole.textContent = "EMPLOYEE";
    currentUserDept.textContent = dept.toUpperCase();
    currentUserDept.className = `badge badge-dept-${dept}`;
    chatSubtitle.textContent =
      `Grounded strictly in company-wide and ${dept.toUpperCase()} documents. Remembers your last 5 turns; resets on reload, New Chat, or after 2 hours idle.`;

    setHidden(appView, false);
    questionInput.focus();
  } catch {
    window.location.replace("./employee.html");
  }
}

bootstrap();

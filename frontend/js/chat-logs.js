"use strict";

const { setHidden, makeBadge, makeCopyButton } = window.Ui;

const logsShell = document.getElementById("logsShell");
const adminAvatar = document.getElementById("adminAvatar");
const adminEmail = document.getElementById("adminEmail");
const logoutBtn = document.getElementById("logoutBtn");
const logsError = document.getElementById("logsError");

// Directory view
const directoryView = document.getElementById("directoryView");
const refreshDirBtn = document.getElementById("refreshDirBtn");
const kpiAccounts = document.getElementById("kpiAccounts");
const kpiActiveChatters = document.getElementById("kpiActiveChatters");
const kpiTotalMessages = document.getElementById("kpiTotalMessages");
const employeeSearch = document.getElementById("employeeSearch");
const deptFilter = document.getElementById("deptFilter");
const dirLoading = document.getElementById("dirLoading");
const dirEmpty = document.getElementById("dirEmpty");
const dirList = document.getElementById("dirList");

// Detail view
const detailView = document.getElementById("detailView");
const backToDirBtn = document.getElementById("backToDirBtn");
const selectedAvatar = document.getElementById("selectedAvatar");
const selectedEmail = document.getElementById("selectedEmail");
const selectedRoleBadge = document.getElementById("selectedRoleBadge");
const selectedDeptBadge = document.getElementById("selectedDeptBadge");
const selectedSummary = document.getElementById("selectedSummary");

const dateFilterForm = document.getElementById("dateFilterForm");
const fromDateInput = document.getElementById("fromDateInput");
const toDateInput = document.getElementById("toDateInput");
const applyDateBtn = document.getElementById("applyDateBtn");
const clearDateBtn = document.getElementById("clearDateBtn");
const presetButtons = document.querySelectorAll(".filter-chip[data-preset]");

const chatTruncatedNote = document.getElementById("chatTruncatedNote");
const chatLoading = document.getElementById("chatLoading");
const chatEmpty = document.getElementById("chatEmpty");
const chatHistoryList = document.getElementById("chatHistoryList");

let allEmployees = [];
let selectedEmployee = null;
let searchTimer = null;

function showError(msg) {
  logsError.textContent = msg;
  setHidden(logsError, false);
}

function clearError() {
  logsError.textContent = "";
  setHidden(logsError, true);
}

function displayNameFor(user) {
  if (user && user.name && String(user.name).trim()) return String(user.name).trim();
  return String((user && user.email) || "User").split("@")[0];
}

function initialsFor(label) {
  return String(label || "U").trim().slice(0, 2).toUpperCase();
}

function formatDateTime(iso) {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function toLocalDateTimeInputValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function toIsoParam(inputValue) {
  if (!inputValue) return "";
  const ms = Date.parse(inputValue);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function setActivePreset(preset) {
  for (const btn of presetButtons) {
    btn.classList.toggle("active", btn.dataset.preset === preset);
  }
}

async function loadDepartments() {
  try {
    const data = await window.Api.listDepartments({ silent: true });
    const depts = (Array.isArray(data.departments) ? data.departments : []).filter(
      (d) => !d.is_document_only
    );
    const prev = deptFilter.value || "all";
    deptFilter.replaceChildren();
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "All Departments";
    deptFilter.appendChild(allOpt);
    for (const d of depts) {
      const opt = document.createElement("option");
      opt.value = d.name;
      opt.textContent = d.display_name || d.name.toUpperCase();
      deptFilter.appendChild(opt);
    }
    if (depts.some((d) => d.name === prev)) {
      deptFilter.value = prev;
    }
  } catch {
    // Keep "All Departments" fallback if department list is temporarily unavailable
  }
}

function renderDirectory(employees) {
  kpiAccounts.textContent = String(employees.length);
  const activeCount = employees.filter((e) => Number(e.message_count || 0) > 0).length;
  const totalMsgs = employees.reduce((sum, e) => sum + Number(e.message_count || 0), 0);
  kpiActiveChatters.textContent = String(activeCount);
  kpiTotalMessages.textContent = String(totalMsgs);

  dirList.replaceChildren();
  if (employees.length === 0) {
    setHidden(dirList, true);
    setHidden(dirEmpty, false);
    return;
  }

  for (const emp of employees) {
    const empName = displayNameFor(emp);
    const card = document.createElement("button");
    card.type = "button";
    card.className = "logs-emp-card";

    const left = document.createElement("div");
    left.className = "logs-emp-left";
    const avatar = document.createElement("div");
    avatar.className = emp.role === "admin" ? "avatar avatar-admin" : "avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = initialsFor(empName);

    const info = document.createElement("div");
    info.className = "logs-emp-info";
    const nameEl = document.createElement("div");
    nameEl.className = "logs-emp-email";
    nameEl.textContent = empName;
    const emailEl = document.createElement("div");
    emailEl.className = "xsmall muted";
    emailEl.textContent = emp.email;
    const badges = document.createElement("div");
    badges.className = "logs-emp-badges";
    badges.appendChild(
      makeBadge(emp.role === "admin" ? "ADMIN" : "EMPLOYEE", emp.role === "admin" ? "badge-admin" : "badge-user")
    );
    const dept = String(emp.department || "operations").toLowerCase();
    badges.appendChild(makeBadge(dept.toUpperCase(), `badge-dept-${dept}`));
    info.appendChild(nameEl);
    info.appendChild(emailEl);
    info.appendChild(badges);
    left.appendChild(avatar);
    left.appendChild(info);

    const right = document.createElement("div");
    right.className = "logs-emp-stats";
    const msgStat = document.createElement("div");
    msgStat.className = "logs-stat-main";
    const msgCount = Number(emp.message_count || 0);
    const convCount = Number(emp.conversation_count || 0);
    msgStat.textContent = `${msgCount} msg${msgCount === 1 ? "" : "s"} · ${convCount} session${convCount === 1 ? "" : "s"}`;
    const timeStat = document.createElement("div");
    timeStat.className = "xsmall muted";
    timeStat.textContent = emp.last_message_at ? `Last: ${formatDateTime(emp.last_message_at)}` : "No chats yet";
    const cta = document.createElement("span");
    cta.className = "logs-view-cta";
    cta.textContent = "View Chats →";
    right.appendChild(msgStat);
    right.appendChild(timeStat);
    right.appendChild(cta);

    card.appendChild(left);
    card.appendChild(right);
    card.addEventListener("click", () => openEmployeeLogs(emp));
    dirList.appendChild(card);
  }

  setHidden(dirEmpty, true);
  setHidden(dirList, false);
}

function applyLocalDirectoryFilters() {
  const dept = String(deptFilter.value || "all").toLowerCase();
  const query = employeeSearch.value.trim().toLowerCase();
  const filtered = allEmployees.filter((emp) => {
    const deptMatch = dept === "all" || String(emp.department || "").toLowerCase() === dept;
    const empName = displayNameFor(emp).toLowerCase();
    const empEmail = String(emp.email || "").toLowerCase();
    const queryMatch = !query || empName.includes(query) || empEmail.includes(query);
    return deptMatch && queryMatch;
  });
  renderDirectory(filtered);
}

async function loadDirectory({ force = false } = {}) {
  clearError();
  const cached = !force ? window.Api.peekCache("chat_employees:all") : null;
  if (cached && Array.isArray(cached.employees)) {
    allEmployees = cached.employees;
    applyLocalDirectoryFilters();
    setHidden(dirLoading, true);
    return;
  }

  setHidden(dirLoading, false);
  setHidden(dirEmpty, true);
  setHidden(dirList, true);

  try {
    // Cache the full directory once, then filter by department/search instantaneously on the client
    const data = await window.Api.listChatEmployees({ force, silent: true });
    allEmployees = Array.isArray(data.employees) ? data.employees : [];
    applyLocalDirectoryFilters();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showError(err.message || "Failed to load employees.");
  } finally {
    setHidden(dirLoading, true);
  }
}

function buildMessageCard(msg, owner) {
  const ownerName = displayNameFor(owner);
  const ownerEmail = (owner && owner.email) || "";
  const isUser = msg.role === "user";
  const card = document.createElement("div");
  card.className = isUser
    ? "logs-msg logs-msg-user"
    : msg.insufficient_context
      ? "logs-msg logs-msg-ai insufficient"
      : "logs-msg logs-msg-ai";

  const head = document.createElement("div");
  head.className = "logs-msg-head";

  const who = document.createElement("div");
  who.className = "chat-assistant-meta";
  if (isUser) {
    const av = document.createElement("span");
    av.className = "logs-mini-avatar";
    av.textContent = initialsFor(ownerName);
    const lbl = document.createElement("span");
    lbl.className = "chat-bubble-label";
    lbl.textContent = `${ownerName} (${ownerEmail})`;
    who.appendChild(av);
    who.appendChild(lbl);
  } else {
    const dot = document.createElement("span");
    dot.className = "ai-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = "EK";
    const lbl = document.createElement("span");
    lbl.className = "chat-bubble-label";
    lbl.textContent = "Knowledge Assistant";
    who.appendChild(dot);
    who.appendChild(lbl);
    if (msg.insufficient_context) {
      who.appendChild(makeBadge("No Relevant Info", "badge-admin"));
    }
  }

  const metaRight = document.createElement("div");
  metaRight.className = "logs-msg-meta";
  const ts = document.createElement("span");
  ts.className = "xsmall muted";
  ts.textContent = formatDateTime(msg.created_at);
  metaRight.appendChild(ts);
  if (!isUser && msg.content) {
    metaRight.appendChild(makeCopyButton(msg.content));
  }

  head.appendChild(who);
  head.appendChild(metaRight);

  const body = document.createElement("div");
  body.className = "chat-bubble-body";
  body.textContent = msg.content || "";

  card.appendChild(head);
  card.appendChild(body);

  // Show compact source pills on AI replies for admin audit visibility
  if (!isUser && Array.isArray(msg.sources) && msg.sources.length > 0 && !msg.insufficient_context) {
    const sourcesRow = document.createElement("div");
    sourcesRow.className = "logs-sources-row";
    const sLabel = document.createElement("span");
    sLabel.className = "xsmall muted";
    sLabel.textContent = "Sources:";
    sourcesRow.appendChild(sLabel);
    for (const s of msg.sources) {
      const chip = document.createElement("span");
      chip.className = "role-chip";
      const pct = typeof s.score === "number" ? ` (${Math.round(s.score * 100)}%)` : "";
      chip.textContent = `${s.filename || "unknown"}${pct}`;
      sourcesRow.appendChild(chip);
    }
    card.appendChild(sourcesRow);
  }

  return card;
}

function groupIntoPairs(messages) {
  const userById = new Map();
  const assistantByParent = new Map();
  const pairs = [];
  const usedAssistantIds = new Set();

  for (const m of messages) {
    if (m.role === "user") {
      userById.set(String(m.id), m);
    } else if (m.parent_id !== null && m.parent_id !== undefined) {
      assistantByParent.set(String(m.parent_id), m);
    }
  }

  for (const m of messages) {
    if (m.role === "user") {
      const reply = assistantByParent.get(String(m.id)) || null;
      if (reply) usedAssistantIds.add(String(reply.id));
      pairs.push({
        conversationId: m.conversation_id,
        startedAt: m.created_at,
        userMsg: m,
        aiMsg: reply,
      });
    } else if (!usedAssistantIds.has(String(m.id))) {
      // Orphan AI message inside filtered date range (question fell outside From/To cutoff)
      pairs.push({
        conversationId: m.conversation_id,
        startedAt: m.created_at,
        userMsg: null,
        aiMsg: m,
      });
    }
  }

  return pairs;
}

function renderChatHistory(messages, truncated) {
  chatHistoryList.replaceChildren();
  setHidden(chatTruncatedNote, !truncated);

  if (messages.length === 0) {
    setHidden(chatHistoryList, true);
    setHidden(chatEmpty, false);
    selectedSummary.textContent = "0 messages in selected range";
    return;
  }

  const pairs = groupIntoPairs(messages);
  const sessions = new Set(messages.map((m) => m.conversation_id)).size;
  selectedSummary.textContent =
    `${messages.length} message${messages.length === 1 ? "" : "s"} · ` +
    `${sessions} session${sessions === 1 ? "" : "s"}`;

  let lastConversationId = null;
  for (const pair of pairs) {
    if (pair.conversationId !== lastConversationId) {
      lastConversationId = pair.conversationId;
      const divider = document.createElement("div");
      divider.className = "logs-session-divider";
      const label = document.createElement("span");
      label.textContent = `Session · ${formatDateTime(pair.startedAt)} · ID ${String(pair.conversationId).slice(0, 8)}`;
      divider.appendChild(label);
      chatHistoryList.appendChild(divider);
    }

    const pairWrap = document.createElement("article");
    pairWrap.className = "logs-pair";
    if (pair.userMsg) {
      pairWrap.appendChild(buildMessageCard(pair.userMsg, selectedEmployee));
    }
    if (pair.aiMsg) {
      pairWrap.appendChild(buildMessageCard(pair.aiMsg, selectedEmployee));
    }
    chatHistoryList.appendChild(pairWrap);
  }

  setHidden(chatEmpty, true);
  setHidden(chatHistoryList, false);
}

async function loadSelectedEmployeeLogs({ force = false } = {}) {
  if (!selectedEmployee) return;
  clearError();

  const fromIso = toIsoParam(fromDateInput.value);
  const toIso = toIsoParam(toDateInput.value);
  if (fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso)) {
    showError("'From' date/time must be earlier than 'To' date/time.");
    return;
  }

  const params = new URLSearchParams();
  if (fromIso) params.set("from", fromIso);
  if (toIso) params.set("to", toIso);
  const cacheKey = `chat_logs:${selectedEmployee.id}:${params.toString() || "all"}`;
  const cached = !force ? window.Api.peekCache(cacheKey) : null;
  if (!cached) {
    setHidden(chatLoading, false);
    setHidden(chatEmpty, true);
    setHidden(chatHistoryList, true);
    setHidden(chatTruncatedNote, true);
  }

  try {
    const data = await window.Api.getUserChatLogs(selectedEmployee.id, {
      from: fromIso,
      to: toIso,
      force,
      silent: true,
    });
    renderChatHistory(Array.isArray(data.messages) ? data.messages : [], Boolean(data.truncated));
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showError(err.message || "Failed to load chat history.");
  } finally {
    setHidden(chatLoading, true);
  }
}

function openEmployeeLogs(emp) {
  selectedEmployee = emp;
  const empName = displayNameFor(emp);
  selectedAvatar.textContent = initialsFor(empName);
  selectedAvatar.className = emp.role === "admin" ? "avatar avatar-admin" : "avatar";
  selectedEmail.textContent = `${empName} · ${emp.email}`;
  selectedRoleBadge.textContent = emp.role === "admin" ? "ADMIN" : "EMPLOYEE";
  selectedRoleBadge.className = emp.role === "admin" ? "badge badge-admin" : "badge badge-user";
  const dept = String(emp.department || "operations").toLowerCase();
  selectedDeptBadge.textContent = dept.toUpperCase();
  selectedDeptBadge.className = `badge badge-dept-${dept}`;
  selectedSummary.textContent = "Loading messages...";

  fromDateInput.value = "";
  toDateInput.value = "";
  setActivePreset("all");

  setHidden(directoryView, true);
  setHidden(detailView, false);
  loadSelectedEmployeeLogs();
}

backToDirBtn.addEventListener("click", () => {
  selectedEmployee = null;
  clearError();
  setHidden(detailView, true);
  setHidden(directoryView, false);
});

deptFilter.addEventListener("change", () => applyLocalDirectoryFilters());

employeeSearch.addEventListener("input", () => {
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    searchTimer = null;
    applyLocalDirectoryFilters();
  }, 120);
});

refreshDirBtn.addEventListener("click", async () => {
  refreshDirBtn.disabled = true;
  refreshDirBtn.classList.add("is-loading");
  try {
    await Promise.all([loadDepartments(), loadDirectory({ force: true })]);
  } finally {
    refreshDirBtn.disabled = false;
    refreshDirBtn.classList.remove("is-loading");
  }
});

dateFilterForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setActivePreset("custom");
  applyDateBtn.disabled = true;
  applyDateBtn.classList.add("is-loading");
  try {
    await loadSelectedEmployeeLogs({ force: true });
  } finally {
    applyDateBtn.disabled = false;
    applyDateBtn.classList.remove("is-loading");
  }
});

clearDateBtn.addEventListener("click", () => {
  fromDateInput.value = "";
  toDateInput.value = "";
  setActivePreset("all");
  loadSelectedEmployeeLogs({ force: true });
});

for (const btn of presetButtons) {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.preset;
    const now = new Date();
    if (preset === "all") {
      fromDateInput.value = "";
      toDateInput.value = "";
    } else if (preset === "today") {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0);
      fromDateInput.value = toLocalDateTimeInputValue(start);
      toDateInput.value = toLocalDateTimeInputValue(now);
    } else if (preset === "7d") {
      const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      fromDateInput.value = toLocalDateTimeInputValue(start);
      toDateInput.value = toLocalDateTimeInputValue(now);
    } else if (preset === "30d") {
      const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      fromDateInput.value = toLocalDateTimeInputValue(start);
      toDateInput.value = toLocalDateTimeInputValue(now);
    }
    setActivePreset(preset);
    loadSelectedEmployeeLogs();
  });
}

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  logoutBtn.classList.add("is-loading");
  try {
    await window.Api.logout();
  } finally {
    window.location.replace("./admin.html");
  }
});

async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser({ silent: true });
    const user = data.user;
    if (user.role !== "admin") {
      window.location.replace("./index.html");
      return;
    }

    adminAvatar.textContent = initialsFor(user.email);
    adminEmail.textContent = user.email;
    setHidden(logsShell, false);
    await Promise.all([loadDepartments(), loadDirectory()]);
  } catch {
    window.location.replace("./admin.html");
  }
}

bootstrap();

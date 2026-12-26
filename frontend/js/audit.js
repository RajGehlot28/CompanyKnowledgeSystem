"use strict";

const { setHidden, makeBadge } = window.Ui;

const ACTION_LABELS = {
  login: ["Signed in", "badge-user"],
  login_failed: ["Sign-in failed", "badge-event-medium"],
  logout: ["Signed out", "badge-user"],
  signup: ["Signed up", "badge-user"],
  account_locked: ["Account locked", "badge-event-high"],
  user_created: ["User created", "badge-user"],
  user_updated: ["User changed", "badge-event-medium"],
  department_created: ["Department created", "badge-user"],
  department_deleted: ["Department deleted", "badge-event-high"],
  document_uploaded: ["Document uploaded", "badge-user"],
  document_updated: ["Access changed", "badge-event-medium"],
  document_deleted: ["Document deleted", "badge-event-high"],
  chats_viewed: ["Chats viewed", "badge-event-medium"],
  old_data_deleted: ["Old data deleted", "badge-user"],
};
const FIELD_LABELS = {
  name: "Name",
  email: "Email",
  department: "Department",
  allowed_roles: "Access",
};
const REASON_LABELS = {
  wrong_credentials_or_locked: "Wrong email or password, or account locked",
  wrong_login_page: "Used the wrong login page",
  department_deleted: "Because its department was deleted",
};

const auditShell = document.getElementById("auditShell");
const auditError = document.getElementById("auditError");
const auditSearch = document.getElementById("auditSearch");
const actionFilter = document.getElementById("actionFilter");
const dayButtons = document.querySelectorAll(".filter-chip[data-days]");
const auditEmpty = document.getElementById("auditEmpty");
const auditWrapper = document.getElementById("auditWrapper");
const auditBody = document.getElementById("auditBody");
const loadMoreBtn = document.getElementById("loadMoreBtn");

let days = "30";
let lastEntryId = "";
let latestRequest = 0;
let searchTimer = null;

function formatTime(value) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

function formatValue(value) {
  return Array.isArray(value) ? value.join(", ") : String(value);
}

function describe({ action, details }) {
  const parts = [];
  for (const [field, [before, after]] of Object.entries(details.changes || {})) {
    parts.push(`${FIELD_LABELS[field] || field}: ${formatValue(before)} \u2192 ${formatValue(after)}`);
  }
  if (details.password_reset) parts.push("Password reset");
  if (details.role) parts.push(`Role: ${details.role === "admin" ? "admin" : "employee"}`);
  if (details.department) parts.push(`Department: ${details.department}`);
  if (details.allowed_roles) parts.push(`Access: ${formatValue(details.allowed_roles)}`);
  if (details.reason) parts.push(REASON_LABELS[details.reason] || details.reason);
  if (action === "chats_viewed") {
    if (details.from) parts.push(`From ${formatTime(details.from)}`);
    if (details.to) parts.push(`To ${formatTime(details.to)}`);
    if (!details.from && !details.to) parts.push("Full history");
  }
  if (action === "department_deleted") {
    parts.push(`${details.reassigned_users} users moved, ${details.updated_documents} documents changed`);
  }
  if (action === "old_data_deleted") {
    parts.push(`${details.count} deleted, older than ${details.older_than_days} days`);
  }
  return parts.join("; ") || "\u2014";
}

function appendEntries(entries) {
  for (const entry of entries) {
    const [label, badge] = ACTION_LABELS[entry.action] || [entry.action, "badge-user"];
    // Failed sign-ins and lockouts have no known person behind them
    const nobody = entry.action === "old_data_deleted" ? "System" : "Unknown";
    const row = document.createElement("tr");
    const cells = [
      formatTime(entry.created_at),
      entry.actor_email || nobody,
      makeBadge(label, badge),
      entry.target || "\u2014",
      describe(entry),
      entry.ip || "\u2014",
    ];
    for (const content of cells) {
      const cell = document.createElement("td");
      cell.append(content);
      row.appendChild(cell);
    }
    row.children[3].className = "event-excerpt";
    row.children[4].className = "event-excerpt";
    auditBody.appendChild(row);
    lastEntryId = entry.id;
  }
}

async function loadEntries({ more = false } = {}) {
  setHidden(auditError, true);
  loadMoreBtn.disabled = true;
  latestRequest += 1;
  const requestId = latestRequest;
  try {
    const result = await window.Api.getAuditLog({
      days,
      action: actionFilter.value,
      search: auditSearch.value.trim(),
      before: more ? lastEntryId : "",
    });
    // A newer filter was applied while this one was loading
    if (requestId !== latestRequest) return;

    if (!more) auditBody.replaceChildren();
    appendEntries(result.entries);
    const isEmpty = auditBody.children.length === 0;
    setHidden(auditEmpty, !isEmpty);
    setHidden(auditWrapper, isEmpty);
    setHidden(loadMoreBtn, !result.has_more);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    auditError.textContent = err.message || "Failed to load the audit log.";
    setHidden(auditError, false);
  } finally {
    loadMoreBtn.disabled = false;
  }
}

for (const btn of dayButtons) {
  btn.addEventListener("click", () => {
    days = btn.dataset.days;
    for (const other of dayButtons) other.classList.toggle("active", other === btn);
    loadEntries();
  });
}
actionFilter.addEventListener("change", () => loadEntries());
auditSearch.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => loadEntries(), 300);
});
document.getElementById("refreshBtn").addEventListener("click", () => loadEntries());
loadMoreBtn.addEventListener("click", () => loadEntries({ more: true }));
document.getElementById("logoutBtn").addEventListener("click", async () => {
  try {
    await window.Api.logout();
  } finally {
    window.location.replace("./admin.html");
  }
});

async function bootstrap() {
  try {
    const { user } = await window.Api.getCurrentUser();
    if (user.role !== "admin") {
      window.location.replace("./index.html");
      return;
    }
    document.getElementById("adminEmail").textContent = user.email;
    document.getElementById("adminAvatar").textContent = user.email.slice(0, 2).toUpperCase();
  } catch {
    window.location.replace("./admin.html");
    return;
  }
  for (const [action, [label]] of Object.entries(ACTION_LABELS)) {
    const option = document.createElement("option");
    option.value = action;
    option.textContent = label;
    actionFilter.appendChild(option);
  }
  setHidden(auditShell, false);
  await loadEntries();
}

bootstrap();

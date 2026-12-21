"use strict";

const adminShell = document.getElementById("adminShell");
const adminAvatar = document.getElementById("adminAvatar");
const adminUsername = document.getElementById("adminUsername");
const logoutBtn = document.getElementById("logoutBtn");

// Nav & tabs
const navButtons = document.querySelectorAll(".nav-item");
const tabSections = {
  documents: document.getElementById("tabDocuments"),
  users: document.getElementById("tabUsers"),
  ask: document.getElementById("tabAsk"),
};

// KPIs
const kpiDocs = document.getElementById("kpiDocs");
const kpiChunks = document.getElementById("kpiChunks");
const kpiConfidential = document.getElementById("kpiConfidential");
const kpiUsers = document.getElementById("kpiUsers");

// Upload form
const uploadForm = document.getElementById("uploadForm");
const fileInput = document.getElementById("fileInput");
const uploadDepartment = document.getElementById("uploadDepartment");
const uploadSensitivity = document.getElementById("uploadSensitivity");
const uploadRolesGroup = document.getElementById("uploadRolesGroup");
const uploadBtn = document.getElementById("uploadBtn");
const uploadStatus = document.getElementById("uploadStatus");

// Document table
const refreshDocsBtn = document.getElementById("refreshDocsBtn");
const docSearchInput = document.getElementById("docSearchInput");
const docsFeedback = document.getElementById("docsFeedback");
const docsError = document.getElementById("docsError");
const docsLoading = document.getElementById("docsLoading");
const docsEmpty = document.getElementById("docsEmpty");
const docsTableWrapper = document.getElementById("docsTableWrapper");
const docsTableBody = document.getElementById("docsTableBody");

// Users table
const refreshUsersBtn = document.getElementById("refreshUsersBtn");
const usersFeedback = document.getElementById("usersFeedback");
const usersError = document.getElementById("usersError");
const usersLoading = document.getElementById("usersLoading");
const usersTableWrapper = document.getElementById("usersTableWrapper");
const usersTableBody = document.getElementById("usersTableBody");

// Ask AI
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

// Edit ACL Modal
const editModal = document.getElementById("editModal");
const editModalFilename = document.getElementById("editModalFilename");
const closeModalBtn = document.getElementById("closeModalBtn");
const cancelModalBtn = document.getElementById("cancelModalBtn");
const editForm = document.getElementById("editForm");
const editDepartment = document.getElementById("editDepartment");
const editSensitivity = document.getElementById("editSensitivity");
const editRolesGroup = document.getElementById("editRolesGroup");
const editError = document.getElementById("editError");
const saveMetaBtn = document.getElementById("saveMetaBtn");

let allDocuments = [];
let editingDocId = null;

function setHidden(el, hidden) {
  el.classList.toggle("hidden", hidden);
}

function showBanner(el, message) {
  el.textContent = message;
  setHidden(el, false);
}

function clearBanner(el) {
  el.textContent = "";
  setHidden(el, true);
}

function makeBadge(text, className) {
  const span = document.createElement("span");
  span.className = `badge ${className}`;
  span.textContent = text;
  return span;
}

function getCheckedRoles(container) {
  const roles = new Set(["admin"]);
  const inputs = container.querySelectorAll('input[type="checkbox"]');
  for (const input of inputs) {
    if (input.checked) roles.add(input.value);
  }
  return Array.from(roles).sort();
}

function setCheckedRoles(container, roles) {
  const roleSet = new Set(roles || ["admin"]);
  const inputs = container.querySelectorAll('input[type="checkbox"]');
  for (const input of inputs) {
    input.checked = input.value === "admin" || roleSet.has(input.value);
  }
}

function formatDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

function switchTab(tabName) {
  for (const btn of navButtons) {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  }
  for (const [name, section] of Object.entries(tabSections)) {
    setHidden(section, name !== tabName);
  }
  if (tabName === "users") {
    loadUsers();
  }
}

for (const btn of navButtons) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}

function updateKpis(docs) {
  kpiDocs.textContent = String(docs.length);
  const chunks = docs.reduce((sum, d) => sum + Number(d.chunk_count || 0), 0);
  kpiChunks.textContent = String(chunks);
  const conf = docs.filter((d) => d.sensitivity === "confidential").length;
  kpiConfidential.textContent = String(conf);
}

function renderDocuments() {
  const q = docSearchInput.value.trim().toLowerCase();
  const filtered = allDocuments.filter((doc) => {
    if (!q) return true;
    return (
      String(doc.filename || "").toLowerCase().includes(q) ||
      String(doc.department || "").toLowerCase().includes(q) ||
      (doc.allowed_roles || []).join(" ").toLowerCase().includes(q)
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
    const dept = String(doc.department || "operations").toLowerCase();
    deptTd.appendChild(makeBadge(dept.toUpperCase(), `badge-dept-${dept}`));
    tr.appendChild(deptTd);

    const sensTd = document.createElement("td");
    const sens = String(doc.sensitivity || "internal").toLowerCase();
    sensTd.appendChild(makeBadge(sens.toUpperCase(), `badge-sens-${sens}`));
    tr.appendChild(sensTd);

    const rolesTd = document.createElement("td");
    const chipList = document.createElement("div");
    chipList.className = "role-chip-list";
    for (const r of doc.allowed_roles || ["admin"]) {
      const chip = document.createElement("span");
      const extra = r === "admin" ? " role-chip-admin" : r === "all" ? " role-chip-all" : "";
      chip.className = `role-chip${extra}`;
      chip.textContent = r;
      chipList.appendChild(chip);
    }
    rolesTd.appendChild(chipList);
    tr.appendChild(rolesTd);

    const chunksTd = document.createElement("td");
    chunksTd.textContent = String(doc.chunk_count ?? 0);
    tr.appendChild(chunksTd);

    const actionsTd = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "row-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-ghost btn-sm";
    editBtn.textContent = "Edit Roles";
    editBtn.addEventListener("click", () => openEditModal(doc));
    actions.appendChild(editBtn);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-sm";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => handleDeleteDocument(doc.document_id, doc.filename, delBtn));
    actions.appendChild(delBtn);

    actionsTd.appendChild(actions);
    tr.appendChild(actionsTd);

    docsTableBody.appendChild(tr);
  }

  setHidden(docsEmpty, true);
  setHidden(docsTableWrapper, false);
}

async function loadDocuments() {
  clearBanner(docsError);
  setHidden(docsLoading, false);
  setHidden(docsEmpty, true);
  setHidden(docsTableWrapper, true);

  try {
    const data = await window.Api.listDocuments();
    allDocuments = Array.isArray(data.documents) ? data.documents : [];
    updateKpis(allDocuments);
    renderDocuments();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showBanner(docsError, err.message || "Failed to load documents.");
  } finally {
    setHidden(docsLoading, true);
  }
}

function renderUploadResults(results) {
  uploadStatus.replaceChildren();
  if (!results || results.length === 0) {
    setHidden(uploadStatus, true);
    return;
  }

  for (const item of results) {
    const div = document.createElement("div");
    const cls =
      item.status === "uploaded"
        ? "status-uploaded"
        : item.status === "duplicate"
          ? "status-duplicate"
          : "status-error";
    div.className = `status-item ${cls}`;
    div.textContent = `${item.filename}: ${item.message}`;
    uploadStatus.appendChild(div);
  }
  setHidden(uploadStatus, false);
}

async function handleDeleteDocument(documentId, filename, btn) {
  if (!window.confirm(`Delete "${filename}" from PostgreSQL and Qdrant?`)) return;
  clearBanner(docsError);
  clearBanner(docsFeedback);
  btn.disabled = true;

  try {
    await window.Api.deleteDocument(documentId);
    showBanner(docsFeedback, `Deleted "${filename}" and its vector embeddings.`);
    await loadDocuments();
  } catch (err) {
    showBanner(docsError, err.message || "Delete failed.");
    btn.disabled = false;
  }
}

function openEditModal(doc) {
  editingDocId = doc.document_id;
  editModalFilename.textContent = doc.filename;
  editDepartment.value = doc.department || "operations";
  editSensitivity.value = doc.sensitivity || "internal";
  setCheckedRoles(editRolesGroup, doc.allowed_roles);
  clearBanner(editError);
  setHidden(editModal, false);
}

function closeEditModal() {
  editingDocId = null;
  setHidden(editModal, true);
}

closeModalBtn.addEventListener("click", closeEditModal);
cancelModalBtn.addEventListener("click", closeEditModal);

editForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!editingDocId) return;
  clearBanner(editError);
  clearBanner(docsFeedback);
  saveMetaBtn.disabled = true;

  try {
    const metadata = {
      department: editDepartment.value,
      sensitivity: editSensitivity.value,
      allowed_roles: getCheckedRoles(editRolesGroup),
    };
    await window.Api.updateDocumentMetadata(editingDocId, metadata);
    closeEditModal();
    showBanner(docsFeedback, "Document ACL permissions updated live in PostgreSQL and Qdrant.");
    await loadDocuments();
  } catch (err) {
    showBanner(editError, err.message || "Failed to update permissions.");
  } finally {
    saveMetaBtn.disabled = false;
  }
});

uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearBanner(docsError);
  clearBanner(docsFeedback);
  setHidden(uploadStatus, true);

  const files = fileInput.files;
  if (!files || files.length === 0) {
    showBanner(docsError, "Select at least one file.");
    return;
  }

  uploadBtn.disabled = true;
  uploadBtn.textContent = "Uploading & Indexing...";

  try {
    const metadata = {
      department: uploadDepartment.value,
      sensitivity: uploadSensitivity.value,
      allowed_roles: getCheckedRoles(uploadRolesGroup),
    };
    const data = await window.Api.uploadDocuments(files, metadata);
    renderUploadResults(data.results || []);
    fileInput.value = "";
    await loadDocuments();
  } catch (err) {
    showBanner(docsError, err.message || "Upload failed.");
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.textContent = "Upload & Index Documents";
  }
});

docSearchInput.addEventListener("input", renderDocuments);
refreshDocsBtn.addEventListener("click", loadDocuments);

// Users & Departments
async function loadUsers() {
  clearBanner(usersError);
  setHidden(usersLoading, false);
  setHidden(usersTableWrapper, true);

  try {
    const data = await window.Api.listUsers();
    const users = Array.isArray(data.users) ? data.users : [];
    kpiUsers.textContent = String(users.length);
    renderUsers(users);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showBanner(usersError, err.message || "Failed to load users.");
  } finally {
    setHidden(usersLoading, true);
  }
}

function renderUsers(users) {
  usersTableBody.replaceChildren();

  for (const user of users) {
    const tr = document.createElement("tr");

    const idTd = document.createElement("td");
    idTd.textContent = String(user.id);
    tr.appendChild(idTd);

    const nameTd = document.createElement("td");
    nameTd.className = "filename-cell";
    nameTd.textContent = user.email;
    tr.appendChild(nameTd);

    const roleTd = document.createElement("td");
    roleTd.appendChild(
      makeBadge(user.role.toUpperCase(), user.role === "admin" ? "badge-admin" : "badge-user")
    );
    tr.appendChild(roleTd);

    const deptTd = document.createElement("td");
    const select = document.createElement("select");
    select.className = "dept-inline-select";
    for (const dept of ["hr", "sales", "legal", "finance", "engineering", "marketing", "operations"]) {
      const opt = document.createElement("option");
      opt.value = dept;
      opt.textContent = dept.toUpperCase();
      opt.selected = (user.department || "operations") === dept;
      select.appendChild(opt);
    }
    if (user.role === "admin") {
      select.disabled = true;
    }
    deptTd.appendChild(select);
    tr.appendChild(deptTd);

    const dateTd = document.createElement("td");
    dateTd.textContent = formatDate(user.created_at);
    tr.appendChild(dateTd);

    const actionTd = document.createElement("td");
    if (user.role === "admin") {
      const note = document.createElement("span");
      note.className = "muted xsmall";
      note.textContent = "All access";
      actionTd.appendChild(note);
    } else {
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "btn btn-primary btn-sm";
      saveBtn.textContent = "Save";
      saveBtn.addEventListener("click", async () => {
        clearBanner(usersError);
        clearBanner(usersFeedback);
        saveBtn.disabled = true;
        try {
          await window.Api.updateUserDepartment(user.id, select.value);
          showBanner(
            usersFeedback,
            `Updated ${user.email}'s department to ${select.value.toUpperCase()}.`
          );
        } catch (err) {
          showBanner(usersError, err.message || "Failed to update department.");
        } finally {
          saveBtn.disabled = false;
        }
      });
      actionTd.appendChild(saveBtn);
    }
    tr.appendChild(actionTd);

    usersTableBody.appendChild(tr);
  }

  setHidden(usersTableWrapper, false);
}

refreshUsersBtn.addEventListener("click", loadUsers);

// Ask AI (Admin)
questionInput.addEventListener("input", () => {
  charCount.textContent = `${questionInput.value.length} / 2000`;
});

askForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) {
    showBanner(askError, "Please enter a question.");
    return;
  }

  askedQuestionText.textContent = "";
  answerText.textContent = "";
  citationsList.replaceChildren();
  answerCard.classList.remove("insufficient");
  setHidden(citationsSection, true);
  setHidden(answerCard, true);
  clearBanner(askError);

  askBtn.disabled = true;
  setHidden(askLoading, false);

  try {
    const data = await window.Api.askQuestion(question);
    askedQuestionText.textContent = question;
    answerText.textContent = data.answer || "";
    answerCard.classList.toggle("insufficient", Boolean(data.insufficient_context));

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
    }
    setHidden(answerCard, false);
  } catch (err) {
    showBanner(askError, err.message || "Failed to generate an answer.");
  } finally {
    askBtn.disabled = false;
    setHidden(askLoading, true);
  }
});

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  try {
    await window.Api.logout();
  } finally {
    window.location.replace("./admin.html");
  }
});

async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser();
    const user = data.user;
    if (user.role !== "admin") {
      window.location.replace("./index.html");
      return;
    }

    adminAvatar.textContent = String(user.email || "AD").slice(0, 2).toUpperCase();
    adminUsername.textContent = user.email;
    setHidden(adminShell, false);
    await Promise.all([loadDocuments(), loadUsers()]);
  } catch {
    window.location.replace("./admin.html");
  }
}

bootstrap();

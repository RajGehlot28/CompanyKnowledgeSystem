"use strict";

const adminShell = document.getElementById("adminShell");
const adminAvatar = document.getElementById("adminAvatar");
const adminUsername = document.getElementById("adminUsername");
const logoutBtn = document.getElementById("logoutBtn");

// Nav & tabs (select only in-page tab buttons, not cross-page sidebar links)
const navButtons = document.querySelectorAll(".nav-item[data-tab]");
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

// Users & Departments
const openAddUserBtn = document.getElementById("openAddUserBtn");
const refreshUsersBtn = document.getElementById("refreshUsersBtn");
const subTabUsersBtn = document.getElementById("subTabUsersBtn");
const subTabDeptsBtn = document.getElementById("subTabDeptsBtn");
const usersSubCount = document.getElementById("usersSubCount");
const usersSubView = document.getElementById("usersSubView");
const deptsSubView = document.getElementById("deptsSubView");
const usersFeedback = document.getElementById("usersFeedback");
const usersError = document.getElementById("usersError");
const usersLoading = document.getElementById("usersLoading");
const usersTableWrapper = document.getElementById("usersTableWrapper");
const usersTableBody = document.getElementById("usersTableBody");

// Departments management
const addDeptForm = document.getElementById("addDeptForm");
const newDeptName = document.getElementById("newDeptName");
const addDeptBtn = document.getElementById("addDeptBtn");
const deptsFeedback = document.getElementById("deptsFeedback");
const deptsError = document.getElementById("deptsError");
const deptsTableBody = document.getElementById("deptsTableBody");

// Add User Modal
const addUserModal = document.getElementById("addUserModal");
const closeAddUserBtn = document.getElementById("closeAddUserBtn");
const cancelAddUserBtn = document.getElementById("cancelAddUserBtn");
const addUserForm = document.getElementById("addUserForm");
const newUserName = document.getElementById("newUserName");
const newUserEmail = document.getElementById("newUserEmail");
const newUserRole = document.getElementById("newUserRole");
const newUserDepartment = document.getElementById("newUserDepartment");
const newUserPassword = document.getElementById("newUserPassword");
const addUserError = document.getElementById("addUserError");
const createUserBtn = document.getElementById("createUserBtn");

// Edit User Modal
const editUserModal = document.getElementById("editUserModal");
const editUserSubtitle = document.getElementById("editUserSubtitle");
const closeEditUserBtn = document.getElementById("closeEditUserBtn");
const cancelEditUserBtn = document.getElementById("cancelEditUserBtn");
const editUserForm = document.getElementById("editUserForm");
const editUserName = document.getElementById("editUserName");
const editUserEmail = document.getElementById("editUserEmail");
const editUserDepartment = document.getElementById("editUserDepartment");
const editUserPassword = document.getElementById("editUserPassword");
const editUserError = document.getElementById("editUserError");
const saveUserBtn = document.getElementById("saveUserBtn");

// Ask AI
const adminNewChatBtn = document.getElementById("adminNewChatBtn");
const adminChatResetNotice = document.getElementById("adminChatResetNotice");
const adminChatWelcome = document.getElementById("adminChatWelcome");
const adminChatThread = document.getElementById("adminChatThread");
const askForm = document.getElementById("askForm");
const questionInput = document.getElementById("questionInput");
const charCount = document.getElementById("charCount");
const askBtn = document.getElementById("askBtn");
const askError = document.getElementById("askError");
const askLoading = document.getElementById("askLoading");

// Edit ACL Modal
const editModal = document.getElementById("editModal");
const editModalFilename = document.getElementById("editModalFilename");
const closeModalBtn = document.getElementById("closeModalBtn");
const cancelModalBtn = document.getElementById("cancelModalBtn");
const editForm = document.getElementById("editForm");
const editDepartment = document.getElementById("editDepartment");
const editRolesGroup = document.getElementById("editRolesGroup");
const editError = document.getElementById("editError");
const saveMetaBtn = document.getElementById("saveMetaBtn");

let allDocuments = [];
let allUsers = [];
let allDepartments = [];
let cacheLoaded = { documents: false, users: false, departments: false };
let currentAdminId = null;
let editingDocId = null;
let editingUserId = null;
let usersSubMode = "users"; // "users" | "departments"
// Active conversation_id lives in JS memory only so page reload always starts a fresh session
let activeAdminConversationId = null;

const { setHidden, makeBadge, buildUserBubble, buildAssistantBubble, bindChatComposer } = window.Ui;

function showBanner(el, message) {
  el.textContent = message;
  setHidden(el, false);
}

function clearBanner(el) {
  el.textContent = "";
  setHidden(el, true);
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
  // Serve cached tab data instantly without triggering loaders on every switch
  if (tabName === "documents" && !cacheLoaded.documents) {
    loadDocuments({ silent: true });
  } else if (tabName === "users") {
    if (!cacheLoaded.departments) loadDepartments();
    if (!cacheLoaded.users) loadUsers({ silent: true });
  }
}

for (const btn of navButtons) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}

function updateKpis(docs) {
  kpiDocs.textContent = String(docs.length);
  const chunks = docs.reduce((sum, d) => sum + Number(d.chunk_count || 0), 0);
  kpiChunks.textContent = String(chunks);
  const adminOnly = docs.filter((d) => {
    const roles = Array.isArray(d.allowed_roles) ? d.allowed_roles : [];
    return roles.length === 1 && roles[0] === "admin";
  }).length;
  kpiConfidential.textContent = String(adminOnly);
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

async function loadDocuments({ silent = false, force = false } = {}) {
  clearBanner(docsError);
  const cached = !force ? window.Api.peekCache("documents") : null;
  if (!cached && !silent) {
    setHidden(docsLoading, false);
    setHidden(docsEmpty, true);
    setHidden(docsTableWrapper, true);
  }

  try {
    const data = await window.Api.listDocuments({ silent, force });
    allDocuments = Array.isArray(data.documents) ? data.documents : [];
    cacheLoaded.documents = true;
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
  saveMetaBtn.classList.add("is-loading");

  try {
    const metadata = {
      department: editDepartment.value,
      allowed_roles: getCheckedRoles(editRolesGroup),
    };
    await window.Api.updateDocumentMetadata(editingDocId, metadata);
    closeEditModal();
    showBanner(docsFeedback, "Document ACL permissions updated live in PostgreSQL and Qdrant.");
    await loadDocuments({ force: true });
  } catch (err) {
    showBanner(editError, err.message || "Failed to update permissions.");
  } finally {
    saveMetaBtn.disabled = false;
    saveMetaBtn.classList.remove("is-loading");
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
  uploadBtn.classList.add("is-loading");
  uploadBtn.textContent = "Uploading & Indexing...";

  try {
    const metadata = {
      department: uploadDepartment.value,
      allowed_roles: getCheckedRoles(uploadRolesGroup),
    };
    const data = await window.Api.uploadDocuments(files, metadata);
    renderUploadResults(data.results || []);
    fileInput.value = "";
    await loadDocuments({ force: true });
  } catch (err) {
    showBanner(docsError, err.message || "Upload failed.");
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.classList.remove("is-loading");
    uploadBtn.textContent = "Upload & Index Documents";
  }
});

docSearchInput.addEventListener("input", renderDocuments);
refreshDocsBtn.addEventListener("click", async () => {
  refreshDocsBtn.disabled = true;
  refreshDocsBtn.classList.add("is-loading");
  try {
    await loadDocuments({ force: true });
  } finally {
    refreshDocsBtn.disabled = false;
    refreshDocsBtn.classList.remove("is-loading");
  }
});

// Dynamic Department Sync (keeps Upload, Edit ACL, and User dropdowns synced live)
function getEmployeeDepartments() {
  return allDepartments.filter((d) => !d.is_document_only);
}

function populateDeptSelect(selectEl, list, preferredValue = null) {
  if (!selectEl) return;
  const previous = preferredValue !== null ? preferredValue : selectEl.value;
  selectEl.replaceChildren();
  for (const d of list) {
    const opt = document.createElement("option");
    opt.value = d.name;
    opt.textContent = d.display_name || d.name.toUpperCase();
    selectEl.appendChild(opt);
  }
  if (list.some((d) => d.name === previous)) {
    selectEl.value = previous;
  }
}

function buildRoleChip(value, labelText, { checked = false, disabled = false } = {}) {
  const lbl = document.createElement("label");
  lbl.className = disabled ? "check-chip locked" : "check-chip";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.value = value;
  cb.checked = checked;
  cb.disabled = disabled;
  const span = document.createElement("span");
  span.textContent = labelText;
  lbl.appendChild(cb);
  lbl.appendChild(span);
  return lbl;
}

function rebuildRolesGroup(container, selectedValues) {
  if (!container) return;
  const selected = new Set(selectedValues);
  container.replaceChildren();
  container.appendChild(buildRoleChip("admin", "Admin (always)", { checked: true, disabled: true }));
  container.appendChild(buildRoleChip("all", "All Employees", { checked: selected.has("all") }));
  for (const d of getEmployeeDepartments()) {
    container.appendChild(
      buildRoleChip(d.name, d.display_name || d.name.toUpperCase(), { checked: selected.has(d.name) })
    );
  }
}

function syncDepartmentControls() {
  const empDepts = getEmployeeDepartments();
  populateDeptSelect(uploadDepartment, allDepartments);
  populateDeptSelect(editDepartment, allDepartments);
  populateDeptSelect(newUserDepartment, empDepts);
  populateDeptSelect(editUserDepartment, empDepts);

  const uploadChecked = getCheckedRoles(uploadRolesGroup);
  rebuildRolesGroup(uploadRolesGroup, uploadChecked.length > 1 ? uploadChecked : ["admin", "all"]);
  rebuildRolesGroup(editRolesGroup, getCheckedRoles(editRolesGroup));

  if (allUsers.length > 0) renderUsers(allUsers);
  renderDepartments();
  updateSubTabMeta();
}

function updateSubTabMeta() {
  usersSubCount.textContent =
    usersSubMode === "users"
      ? `${allUsers.length} user(s)`
      : `${allDepartments.length} department(s)`;
}

function setUsersSubMode(mode) {
  usersSubMode = mode;
  const isUsers = mode === "users";
  subTabUsersBtn.classList.toggle("active", isUsers);
  subTabUsersBtn.setAttribute("aria-selected", String(isUsers));
  subTabDeptsBtn.classList.toggle("active", !isUsers);
  subTabDeptsBtn.setAttribute("aria-selected", String(!isUsers));
  setHidden(usersSubView, !isUsers);
  setHidden(deptsSubView, isUsers);
  updateSubTabMeta();
}

async function loadDepartments({ force = false } = {}) {
  clearBanner(deptsError);
  try {
    const data = await window.Api.listDepartments({ force });
    allDepartments = Array.isArray(data.departments) ? data.departments : [];
    cacheLoaded.departments = true;
    syncDepartmentControls();
  } catch (err) {
    showBanner(deptsError, err.message || "Failed to load departments.");
  }
}

function renderDepartments() {
  deptsTableBody.replaceChildren();
  for (const d of allDepartments) {
    const tr = document.createElement("tr");

    const keyTd = document.createElement("td");
    keyTd.className = "filename-cell";
    keyTd.textContent = d.name;
    tr.appendChild(keyTd);

    const nameTd = document.createElement("td");
    nameTd.appendChild(makeBadge(d.display_name || d.name.toUpperCase(), `badge-dept-${d.name}`));
    tr.appendChild(nameTd);

    const scopeTd = document.createElement("td");
    scopeTd.appendChild(
      makeBadge(d.is_document_only ? "Docs Only" : "Users & Docs", d.is_document_only ? "badge-admin" : "badge-user")
    );
    tr.appendChild(scopeTd);

    const uCountTd = document.createElement("td");
    uCountTd.textContent = String(d.user_count ?? 0);
    tr.appendChild(uCountTd);

    const dCountTd = document.createElement("td");
    dCountTd.textContent = String(d.document_count ?? 0);
    tr.appendChild(dCountTd);

    const dateTd = document.createElement("td");
    dateTd.textContent = formatDate(d.created_at);
    tr.appendChild(dateTd);

    const actionTd = document.createElement("td");
    const isProtected = d.name === "operations" || d.name === "executive";

    if (isProtected) {
      const note = document.createElement("span");
      note.className = "muted xsmall";
      note.textContent = "Protected";
      actionTd.appendChild(note);
    } else {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger btn-sm";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => handleDeleteDepartment(d, delBtn));
      actionTd.appendChild(delBtn);
    }
    tr.appendChild(actionTd);

    deptsTableBody.appendChild(tr);
  }
}

async function handleDeleteDepartment(dept, btn) {
  const label = dept.display_name || dept.name;
  const users = Number(dept.user_count ?? 0);
  const docs = Number(dept.document_count ?? 0);
  const aclRefs = Number(dept.acl_ref_count ?? 0);
  const inUse = users > 0 || docs > 0 || aclRefs > 0;

  const message = inUse
    ? `Delete existing department '${label}' (${dept.name})?\n\n` +
      `• ${users} user(s) will be reassigned to Operations.\n` +
      `• ${docs} document(s) will move to Operations.\n` +
      `• '${dept.name}' will be removed from ${aclRefs} document ACL tag(s) (keeps admin & other tags only — no access leak).\n\n` +
      `Changes sync to PostgreSQL and Qdrant.`
    : `Delete department '${label}' (${dept.name})?`;

  if (!window.confirm(message)) return;

  clearBanner(deptsError);
  clearBanner(deptsFeedback);
  btn.disabled = true;

  try {
    const data = await window.Api.deleteDepartment(dept.name, inUse);
    const extra = inUse
      ? ` Reassigned ${data.reassigned_users} user(s) and updated ${data.updated_documents} document(s) in PostgreSQL & Qdrant.`
      : "";
    showBanner(deptsFeedback, `Deleted department '${label}'.${extra}`);
    await Promise.all([
      loadDepartments(),
      loadUsers({ silent: true }),
      loadDocuments({ silent: true }),
    ]);
  } catch (err) {
    showBanner(deptsError, err.message || "Failed to delete department.");
    btn.disabled = false;
  }
}

// Users & Departments
async function loadUsers({ silent = false, force = false } = {}) {
  clearBanner(usersError);
  const cached = !force ? window.Api.peekCache("users") : null;
  if (!cached && !silent) {
    setHidden(usersLoading, false);
    setHidden(usersTableWrapper, true);
  }

  try {
    const data = await window.Api.listUsers({ silent, force });
    allUsers = Array.isArray(data.users) ? data.users : [];
    cacheLoaded.users = true;
    kpiUsers.textContent = String(allUsers.length);
    renderUsers(allUsers);
    updateSubTabMeta();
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

function openEditUserModal(user) {
  editingUserId = user.id;
  editUserSubtitle.textContent = `Account #${user.id} · Role: ${user.role.toUpperCase()}`;
  editUserName.value = user.name || String(user.email || "").split("@")[0];
  editUserEmail.value = user.email || "";
  editUserPassword.value = "";
  populateDeptSelect(editUserDepartment, getEmployeeDepartments(), user.department || "operations");
  editUserDepartment.disabled = user.role === "admin";
  clearBanner(editUserError);
  setHidden(editUserModal, false);
}

function closeEditUserModal() {
  editingUserId = null;
  editUserPassword.value = "";
  setHidden(editUserModal, true);
}

function renderUsers(users) {
  usersTableBody.replaceChildren();
  const empDepts = getEmployeeDepartments();

  for (const user of users) {
    const tr = document.createElement("tr");

    const idTd = document.createElement("td");
    idTd.textContent = String(user.id);
    tr.appendChild(idTd);

    const displayNameTd = document.createElement("td");
    displayNameTd.className = "filename-cell";
    displayNameTd.textContent = user.name || String(user.email || "").split("@")[0];
    tr.appendChild(displayNameTd);

    const nameTd = document.createElement("td");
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
    for (const dept of empDepts) {
      const opt = document.createElement("option");
      opt.value = dept.name;
      opt.textContent = (dept.display_name || dept.name).toUpperCase();
      opt.selected = (user.department || "operations") === dept.name;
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
    const actionRow = document.createElement("div");
    actionRow.className = "row-actions";

    if (user.role !== "admin") {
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
          await Promise.all([loadUsers(), loadDepartments()]);
        } catch (err) {
          showBanner(usersError, err.message || "Failed to update department.");
        } finally {
          saveBtn.disabled = false;
        }
      });
      actionRow.appendChild(saveBtn);
    }

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-ghost btn-sm";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openEditUserModal(user));
    actionRow.appendChild(editBtn);

    actionTd.appendChild(actionRow);
    tr.appendChild(actionTd);

    usersTableBody.appendChild(tr);
  }

  setHidden(usersTableWrapper, false);
}

subTabUsersBtn.addEventListener("click", () => setUsersSubMode("users"));
subTabDeptsBtn.addEventListener("click", () => setUsersSubMode("departments"));
refreshUsersBtn.addEventListener("click", async () => {
  refreshUsersBtn.disabled = true;
  refreshUsersBtn.classList.add("is-loading");
  try {
    await Promise.all([loadUsers({ force: true }), loadDepartments({ force: true })]);
  } finally {
    refreshUsersBtn.disabled = false;
    refreshUsersBtn.classList.remove("is-loading");
  }
});

// Add User modal handlers
openAddUserBtn.addEventListener("click", () => {
  addUserForm.reset();
  newUserRole.value = "user";
  newUserDepartment.disabled = false;
  populateDeptSelect(newUserDepartment, getEmployeeDepartments(), "operations");
  clearBanner(addUserError);
  setHidden(addUserModal, false);
  newUserName.focus();
});
newUserRole.addEventListener("change", () => {
  newUserDepartment.disabled = newUserRole.value === "admin";
});
closeAddUserBtn.addEventListener("click", () => setHidden(addUserModal, true));
cancelAddUserBtn.addEventListener("click", () => setHidden(addUserModal, true));

addUserForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearBanner(addUserError);
  clearBanner(usersFeedback);
  createUserBtn.disabled = true;
  createUserBtn.classList.add("is-loading");

  try {
    const payload = {
      name: newUserName.value.trim(),
      email: newUserEmail.value.trim(),
      role: newUserRole.value,
      department: newUserDepartment.value || "operations",
      password: newUserPassword.value,
    };
    const data = await window.Api.createUser(payload);
    setHidden(addUserModal, true);
    setUsersSubMode("users");
    showBanner(usersFeedback, `Created user ${data.user.name || data.user.email} (${data.user.role.toUpperCase()}).`);
    await Promise.all([loadUsers({ force: true }), loadDepartments({ force: true })]);
  } catch (err) {
    showBanner(addUserError, err.message || "Failed to create user.");
  } finally {
    createUserBtn.disabled = false;
    createUserBtn.classList.remove("is-loading");
  }
});

// Edit User modal handlers
closeEditUserBtn.addEventListener("click", closeEditUserModal);
cancelEditUserBtn.addEventListener("click", closeEditUserModal);

editUserForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!editingUserId) return;
  clearBanner(editUserError);
  clearBanner(usersFeedback);
  saveUserBtn.disabled = true;
  saveUserBtn.classList.add("is-loading");

  try {
    const payload = {
      name: editUserName.value.trim(),
      email: editUserEmail.value.trim(),
    };
    if (!editUserDepartment.disabled) {
      payload.department = editUserDepartment.value;
    }
    if (editUserPassword.value.length > 0) {
      payload.password = editUserPassword.value;
    }

    const data = await window.Api.updateUser(editingUserId, payload);
    const updatedEmail = data.user.email;
    const updatedName = data.user.name || updatedEmail;
    const needReauth = Boolean(data.reauth_required);
    const wasSelf = editingUserId === currentAdminId;
    closeEditUserModal();

    if (needReauth) {
      window.location.replace("./admin.html");
      return;
    }
    if (wasSelf) {
      adminUsername.textContent = updatedName;
      adminAvatar.textContent = String(updatedName).slice(0, 2).toUpperCase();
    }
    showBanner(usersFeedback, `Saved changes for ${updatedName} (${updatedEmail}).`);
    await Promise.all([loadUsers(), loadDepartments()]);
  } catch (err) {
    showBanner(editUserError, err.message || "Failed to save user changes.");
  } finally {
    saveUserBtn.disabled = false;
    saveUserBtn.classList.remove("is-loading");
  }
});

// Add Department handler (immediately refreshes Upload & ACL checkboxes too!)
addDeptForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearBanner(deptsError);
  clearBanner(deptsFeedback);
  const name = newDeptName.value.trim();
  if (!name) return;

  addDeptBtn.disabled = true;
  addDeptBtn.classList.add("is-loading");
  try {
    const data = await window.Api.createDepartment(name);
    newDeptName.value = "";
    showBanner(
      deptsFeedback,
      `Added department '${data.department.display_name}' (${data.department.name}). It is now available in Document Uploads, ACLs, Users, and Sign Up.`
    );
    await loadDepartments({ force: true });
  } catch (err) {
    showBanner(deptsError, err.message || "Failed to add department.");
  } finally {
    addDeptBtn.disabled = false;
    addDeptBtn.classList.remove("is-loading");
  }
});

// Ask AI (Admin — session memory with source citations)
questionInput.addEventListener("input", () => {
  charCount.textContent = `${questionInput.value.length} / 2000`;
});

function clearAdminThreadView() {
  adminChatThread.replaceChildren();
  setHidden(adminChatThread, true);
  setHidden(adminChatWelcome, false);
  clearBanner(askError);
}

function appendAdminChatTurn(question, data) {
  setHidden(adminChatWelcome, true);
  const turn = document.createElement("article");
  turn.className = "chat-turn";

  const userBubble = buildUserBubble("You (Admin)", question);
  const assistantBubble = buildAssistantBubble(data.answer || "", Boolean(data.insufficient_context));

  const citations = Array.isArray(data.citations) ? data.citations : [];
  if (citations.length > 0 && !data.insufficient_context) {
    const citesWrap = document.createElement("div");
    citesWrap.className = "citations-section chat-citations";
    const citesHeading = document.createElement("h3");
    citesHeading.textContent = "Source Citations";
    const citesList = document.createElement("ul");
    citesList.className = "citations-list";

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
      citesList.appendChild(li);
    }

    citesWrap.appendChild(citesHeading);
    citesWrap.appendChild(citesList);
    assistantBubble.appendChild(citesWrap);
  }

  turn.appendChild(userBubble);
  turn.appendChild(assistantBubble);
  adminChatThread.appendChild(turn);
  setHidden(adminChatThread, false);
  adminChatThread.scrollTop = adminChatThread.scrollHeight;
}

bindChatComposer({
  welcomeEl: adminChatWelcome,
  inputEl: questionInput,
  charCountEl: charCount,
  formEl: askForm,
  submitBtn: askBtn,
});

adminNewChatBtn.addEventListener("click", async () => {
  adminNewChatBtn.disabled = true;
  adminNewChatBtn.classList.add("is-loading");
  clearBanner(askError);
  setHidden(adminChatResetNotice, true);
  try {
    const data = await window.Api.newChat();
    activeAdminConversationId = data && data.conversation_id ? data.conversation_id : null;
    clearAdminThreadView();
    questionInput.value = "";
    charCount.textContent = "0 / 2000";
    questionInput.focus();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showBanner(askError, err.message || "Could not start a new chat.");
  } finally {
    adminNewChatBtn.disabled = false;
    adminNewChatBtn.classList.remove("is-loading");
  }
});

askForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) {
    showBanner(askError, "Please enter a question.");
    return;
  }

  clearBanner(askError);
  setHidden(adminChatResetNotice, true);
  askBtn.disabled = true;
  askBtn.classList.add("is-loading");
  adminNewChatBtn.disabled = true;
  setHidden(askLoading, false);

  try {
    const data = await window.Api.askQuestion(question, activeAdminConversationId);
    if (data.history_reset) {
      clearAdminThreadView();
      setHidden(adminChatResetNotice, false);
    }
    if (data.conversation_id) {
      activeAdminConversationId = data.conversation_id;
    }
    appendAdminChatTurn(question, data);
    questionInput.value = "";
    charCount.textContent = "0 / 2000";
    questionInput.focus();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    showBanner(askError, err.message || "Failed to generate an answer.");
  } finally {
    askBtn.disabled = false;
    askBtn.classList.remove("is-loading");
    adminNewChatBtn.disabled = false;
    setHidden(askLoading, true);
  }
});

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

    currentAdminId = user.id;
    const adminDisplay = user.name || String(user.email || "AD").split("@")[0];
    adminAvatar.textContent = String(adminDisplay).slice(0, 2).toUpperCase();
    adminUsername.textContent = adminDisplay;
    const requestedTab = new URLSearchParams(window.location.search).get("tab");
    if (requestedTab && requestedTab in tabSections) {
      switchTab(requestedTab);
    }
    setHidden(adminShell, false);
    // Load cached sections instantaneously in parallel; only cold misses hit Render Postgres
    await Promise.all([loadDepartments(), loadDocuments(), loadUsers()]);
  } catch {
    window.location.replace("./admin.html");
  }
}

bootstrap();

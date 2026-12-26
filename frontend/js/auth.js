"use strict";

const portal = document.body.dataset.portal || "employee";
const portalSubtitle = document.getElementById("portalSubtitle");

const showLoginTab = document.getElementById("showLoginTab");
const showSignupTab = document.getElementById("showSignupTab");

const loginForm = document.getElementById("loginForm");
const loginEmail = document.getElementById("loginEmail");
const loginPassword = document.getElementById("loginPassword");
const loginBtn = document.getElementById("loginBtn");
const loginError = document.getElementById("loginError");

const signupForm = document.getElementById("signupForm");
const signupName = document.getElementById("signupName");
const signupEmail = document.getElementById("signupEmail");
const signupDepartment = document.getElementById("signupDepartment");
const signupPassword = document.getElementById("signupPassword");
const signupConfirmPassword = document.getElementById("signupConfirmPassword");
const signupBtn = document.getElementById("signupBtn");
const signupError = document.getElementById("signupError");

function setHidden(el, hidden) {
  if (el) el.classList.toggle("hidden", hidden);
}

function showError(el, message) {
  if (!el) return;
  el.textContent = message;
  setHidden(el, false);
}

function clearError(el) {
  if (!el) return;
  el.textContent = "";
  setHidden(el, true);
}

function dashboardForRole(role) {
  return role === "admin" ? "./admin-dashboard.html" : "./index.html";
}

function switchMode(mode) {
  if (!showLoginTab || !showSignupTab || !signupForm) return;
  const isSignup = mode === "signup";

  showLoginTab.classList.toggle("active", !isSignup);
  showLoginTab.setAttribute("aria-selected", String(!isSignup));
  showSignupTab.classList.toggle("active", isSignup);
  showSignupTab.setAttribute("aria-selected", String(isSignup));

  setHidden(loginForm, isSignup);
  setHidden(signupForm, !isSignup);
  clearError(loginError);
  clearError(signupError);

  if (portalSubtitle) {
    portalSubtitle.textContent = isSignup
      ? "Choose your department to access authorized company documents."
      : "Sign in to ask grounded questions over your department documents.";
  }

  (isSignup ? (signupName || signupEmail) : loginEmail).focus();
}

if (showLoginTab && showSignupTab) {
  showLoginTab.addEventListener("click", () => switchMode("login"));
  showSignupTab.addEventListener("click", () => switchMode("signup"));
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearError(loginError);
  loginBtn.disabled = true;
  loginBtn.classList.add("is-loading");

  try {
    const data = await window.Api.login(loginEmail.value.trim(), loginPassword.value, portal);
    loginPassword.value = "";
    window.location.replace(dashboardForRole(data.user.role));
  } catch (err) {
    showError(loginError, err.message || "Sign in failed.");
  } finally {
    loginBtn.disabled = false;
    loginBtn.classList.remove("is-loading");
  }
});

if (signupForm) {
  signupForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearError(signupError);

    const name = signupName ? signupName.value.trim() : "";
    const email = signupEmail.value.trim();
    const department = signupDepartment ? signupDepartment.value : "hr";
    const password = signupPassword.value;
    const confirmPassword = signupConfirmPassword.value;

    if (signupName && (name.length < 2 || name.length > 80)) {
      showError(signupError, "Name must be between 2 and 80 characters.");
      return;
    }
    if (password !== confirmPassword) {
      showError(signupError, "Passwords do not match.");
      return;
    }

    signupBtn.disabled = true;
    signupBtn.classList.add("is-loading");
    try {
      const data = await window.Api.signup(email, password, department, name);
      signupPassword.value = "";
      signupConfirmPassword.value = "";
      window.location.replace(dashboardForRole(data.user.role));
    } catch (err) {
      showError(signupError, err.message || "Sign up failed.");
    } finally {
      signupBtn.disabled = false;
      signupBtn.classList.remove("is-loading");
    }
  });
}

async function redirectIfAuthenticated() {
  try {
    const data = await window.Api.getCurrentUser({ silent: true });
    window.location.replace(dashboardForRole(data.user.role));
  } catch {
    loginEmail.focus();
  }
}

async function loadSignupDepartments() {
  if (!signupDepartment) return;
  try {
    const data = await window.Api.listDepartments();
    const depts = (Array.isArray(data.departments) ? data.departments : []).filter(
      (d) => !d.is_document_only
    );
    if (depts.length === 0) return;
    const prev = signupDepartment.value;
    signupDepartment.replaceChildren();
    for (const d of depts) {
      const opt = document.createElement("option");
      opt.value = d.name;
      opt.textContent = d.display_name || d.name.toUpperCase();
      signupDepartment.appendChild(opt);
    }
    if (depts.some((d) => d.name === prev)) {
      signupDepartment.value = prev;
    }
  } catch {
    // Keep built-in fallback <option> list if backend is temporarily unreachable
  }
}

loadSignupDepartments();
redirectIfAuthenticated();

"use strict";

const portal = document.body.dataset.portal || "employee";
const portalSubtitle = document.getElementById("portalSubtitle");

const showLoginTab = document.getElementById("showLoginTab");
const showSignupTab = document.getElementById("showSignupTab");

const loginForm = document.getElementById("loginForm");
const loginUsername = document.getElementById("loginUsername");
const loginPassword = document.getElementById("loginPassword");
const loginBtn = document.getElementById("loginBtn");
const loginError = document.getElementById("loginError");

const signupForm = document.getElementById("signupForm");
const signupUsername = document.getElementById("signupUsername");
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

  (isSignup ? signupUsername : loginUsername).focus();
}

if (showLoginTab && showSignupTab) {
  showLoginTab.addEventListener("click", () => switchMode("login"));
  showSignupTab.addEventListener("click", () => switchMode("signup"));
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearError(loginError);
  loginBtn.disabled = true;

  try {
    const data = await window.Api.login(loginUsername.value.trim(), loginPassword.value, portal);
    loginPassword.value = "";
    window.location.replace(dashboardForRole(data.user.role));
  } catch (err) {
    showError(loginError, err.message || "Sign in failed.");
  } finally {
    loginBtn.disabled = false;
  }
});

if (signupForm) {
  signupForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearError(signupError);

    const username = signupUsername.value.trim();
    const department = signupDepartment ? signupDepartment.value : "general";
    const password = signupPassword.value;
    const confirmPassword = signupConfirmPassword.value;

    if (password !== confirmPassword) {
      showError(signupError, "Passwords do not match.");
      return;
    }

    signupBtn.disabled = true;
    try {
      const data = await window.Api.signup(username, password, department);
      signupPassword.value = "";
      signupConfirmPassword.value = "";
      window.location.replace(dashboardForRole(data.user.role));
    } catch (err) {
      showError(signupError, err.message || "Sign up failed.");
    } finally {
      signupBtn.disabled = false;
    }
  });
}

async function redirectIfAuthenticated() {
  try {
    const data = await window.Api.getCurrentUser();
    window.location.replace(dashboardForRole(data.user.role));
  } catch {
    loginUsername.focus();
  }
}

redirectIfAuthenticated();

"use strict";

const { setHidden, makeBadge } = window.Ui;

const SVG_NS = "http://www.w3.org/2000/svg";
const EVENT_LABELS = {
  question_blocked: ["Question blocked", "badge-event-high"],
  login_locked: ["Account locked", "badge-event-high"],
  answer_withheld: ["Answer filtered", "badge-event-high"],
  upload_suspicious: ["Suspicious upload", "badge-event-medium"],
  question_flagged: ["Question flagged", "badge-event-medium"],
};
const RULE_LABELS = {
  override_instructions: "Tried to override the AI's rules",
  prompt_extraction: "Asked for the system prompt",
  role_override: "Tried to change the AI's role",
  jailbreak_phrase: "Known jailbreak phrase",
  control_tokens: "Fake prompt markup",
  claimed_role: "Claimed a special role",
  fake_message: "Faked a system message",
  mode_switch: "Asked for a special mode",
  encoded_payload: "Encoded instructions",
  secret_request: "Mentioned keys or secrets",
  orders_to_ai: "Text gives the AI orders",
  hidden_characters: "Hidden characters",
  system_prompt_leak: "Answer contained the system prompt",
  internal_error_leak: "Answer contained an internal error",
  secret_redacted: "A key was removed from the answer",
};

const securityShell = document.getElementById("securityShell");
const securityError = document.getElementById("securityError");
const emailSearch = document.getElementById("emailSearch");
const typeFilter = document.getElementById("typeFilter");
const dayButtons = document.querySelectorAll(".filter-chip[data-days]");
const trendChart = document.getElementById("trendChart");
const trendTooltip = document.getElementById("trendTooltip");
const eventsEmpty = document.getElementById("eventsEmpty");
const eventsWrapper = document.getElementById("eventsWrapper");
const eventsBody = document.getElementById("eventsBody");
const loadMoreBtn = document.getElementById("loadMoreBtn");

let days = 30;
let series = [];
let lastEventId = "";
let latestRequest = 0;
let searchTimer = null;

function labelFor(type) {
  return EVENT_LABELS[type] || [type, "badge-user"];
}

function formatDay(day) {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** One entry per day, including the quiet days the server leaves out. */
function fillDays(daily) {
  const byDay = new Map();
  for (const row of daily) {
    const entry = byDay.get(row.day) || { total: 0, types: [] };
    entry.total += row.count;
    entry.types.push(row);
    byDay.set(row.day, entry);
  }
  const today = new Date();
  const filled = [];
  for (let back = days - 1; back >= 0; back -= 1) {
    const day = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back)
    )
      .toISOString()
      .slice(0, 10);
    filled.push({ day, ...(byDay.get(day) || { total: 0, types: [] }) });
  }
  return filled;
}

function svgEl(name, attrs, text) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (text !== undefined) el.textContent = text;
  return el;
}

function niceMax(value) {
  if (value <= 4) return 4;
  const step = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 4, 6, 8, 10].map((m) => m * step).find((m) => m >= value);
}

function showTooltip(entry, centerX) {
  trendTooltip.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = `${formatDay(entry.day)}: ${entry.total} event${entry.total === 1 ? "" : "s"}`;
  trendTooltip.appendChild(title);
  for (const row of entry.types) {
    const line = document.createElement("div");
    line.textContent = `${labelFor(row.event_type)[0]}: ${row.count}`;
    trendTooltip.appendChild(line);
  }
  setHidden(trendTooltip, false);
  const half = trendTooltip.offsetWidth / 2;
  const left = Math.min(Math.max(centerX, half), trendChart.clientWidth - half);
  trendTooltip.style.left = `${left}px`;
}

function renderTrend() {
  const old = trendChart.querySelector("svg");
  if (old) old.remove();
  setHidden(trendTooltip, true);

  const width = Math.max(trendChart.clientWidth, 280);
  const height = 200;
  const pad = { top: 12, right: 8, bottom: 26, left: 32 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(...series.map((d) => d.total)));
  const slot = plotW / series.length;
  const barW = Math.min(Math.max(slot - 2, 1), 24);
  const y = (value) => pad.top + plotH - (value / max) * plotH;

  const total = series.reduce((sum, d) => sum + d.total, 0);
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: "img",
    "aria-label": `${total} security events in the last ${days} days. The event log below lists them.`,
  });

  for (const tick of [0, max / 2, max]) {
    svg.appendChild(
      svgEl("line", { x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick), class: "trend-grid" })
    );
    svg.appendChild(
      svgEl("text", { x: pad.left - 8, y: y(tick) + 4, class: "trend-label", "text-anchor": "end" }, tick)
    );
  }

  const labelEvery = Math.ceil(series.length / Math.max(Math.floor(plotW / 80), 1));
  series.forEach((entry, i) => {
    const center = pad.left + slot * i + slot / 2;
    if (entry.total > 0) {
      const top = y(entry.total);
      const r = Math.min(4, barW / 2, pad.top + plotH - top);
      const x = center - barW / 2;
      svg.appendChild(
        svgEl("path", {
          class: "trend-bar",
          d:
            `M${x},${pad.top + plotH}V${top + r}Q${x},${top} ${x + r},${top}` +
            `H${x + barW - r}Q${x + barW},${top} ${x + barW},${top + r}V${pad.top + plotH}Z`,
        })
      );
    }
    if ((series.length - 1 - i) % labelEvery === 0) {
      const isLast = i === series.length - 1;
      svg.appendChild(
        svgEl(
          "text",
          {
            x: isLast ? width - pad.right : center,
            y: height - 6,
            class: "trend-label",
            "text-anchor": isLast ? "end" : "middle",
          },
          formatDay(entry.day)
        )
      );
    }
    // The hover area is the full column, so short bars are easy to hit
    const hit = svgEl("rect", {
      x: pad.left + slot * i,
      y: pad.top,
      width: slot,
      height: plotH,
      class: "trend-hit",
    });
    hit.addEventListener("pointerenter", () => showTooltip(entry, center));
    hit.addEventListener("pointerleave", () => setHidden(trendTooltip, true));
    svg.appendChild(hit);
  });
  trendChart.appendChild(svg);
}

function renderSummary(report) {
  const countOf = (type) =>
    report.daily.filter((d) => d.event_type === type).reduce((sum, d) => sum + d.count, 0);
  document.getElementById("kpiBlocked").textContent = String(countOf("question_blocked"));
  document.getElementById("kpiLocked").textContent = String(countOf("login_locked"));
  document.getElementById("kpiPeople").textContent = String(report.user_count);
}

function appendEvents(events) {
  for (const event of events) {
    const [label, badge] = labelFor(event.event_type);
    const reason =
      event.event_type === "login_locked"
        ? "Too many wrong passwords"
        : event.rules.map((rule) => RULE_LABELS[rule] || rule).join(", ");
    const row = document.createElement("tr");
    const cells = [
      new Date(event.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
      event.user_email,
      makeBadge(label, badge),
      reason,
      event.excerpt || "—",
    ];
    for (const content of cells) {
      const cell = document.createElement("td");
      cell.append(content);
      row.appendChild(cell);
    }
    row.lastChild.className = "event-excerpt";
    eventsBody.appendChild(row);
    lastEventId = event.id;
  }
}

async function loadEvents({ more = false } = {}) {
  setHidden(securityError, true);
  loadMoreBtn.disabled = true;
  latestRequest += 1;
  const requestId = latestRequest;
  try {
    const report = await window.Api.getSecurityEvents({
      days,
      type: typeFilter.value,
      search: emailSearch.value.trim(),
      before: more ? lastEventId : "",
    });
    // A newer filter was applied while this one was loading
    if (requestId !== latestRequest) return;

    if (!more) {
      eventsBody.replaceChildren();
      renderSummary(report);
      series = fillDays(report.daily);
    }
    appendEvents(report.events);
    const isEmpty = eventsBody.children.length === 0;
    setHidden(eventsEmpty, !isEmpty);
    setHidden(eventsWrapper, isEmpty);
    setHidden(loadMoreBtn, !report.has_more);
    // Drawn last, because the table can add a scrollbar and change the width
    if (!more) renderTrend();
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      window.location.replace("./admin.html");
      return;
    }
    securityError.textContent = err.message || "Failed to load security events.";
    setHidden(securityError, false);
  } finally {
    loadMoreBtn.disabled = false;
  }
}

for (const btn of dayButtons) {
  btn.addEventListener("click", () => {
    days = Number(btn.dataset.days);
    for (const other of dayButtons) other.classList.toggle("active", other === btn);
    loadEvents();
  });
}
typeFilter.addEventListener("change", () => loadEvents());
emailSearch.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => loadEvents(), 300);
});
window.addEventListener("resize", () => {
  if (series.length > 0) renderTrend();
});
document.getElementById("refreshBtn").addEventListener("click", () => loadEvents());
loadMoreBtn.addEventListener("click", () => loadEvents({ more: true }));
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
  for (const [type, [label]] of Object.entries(EVENT_LABELS)) {
    const option = document.createElement("option");
    option.value = type;
    option.textContent = label;
    typeFilter.appendChild(option);
  }
  setHidden(securityShell, false);
  await loadEvents();
}

bootstrap();

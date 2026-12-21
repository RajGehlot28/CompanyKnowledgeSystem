"use strict";

const evalShell = document.getElementById("evalShell");
const adminAvatar = document.getElementById("adminAvatar");
const adminEmail = document.getElementById("adminEmail");
const judgeModelLabel = document.getElementById("judgeModelLabel");
const logoutBtn = document.getElementById("logoutBtn");

const runIdInput = document.getElementById("runIdInput");
const existingRunsList = document.getElementById("existingRuns");
const delayInput = document.getElementById("delayInput");
const loadRunBtn = document.getElementById("loadRunBtn");
const runPendingBtn = document.getElementById("runPendingBtn");
const stopRunBtn = document.getElementById("stopRunBtn");
const evalError = document.getElementById("evalError");
const evalStatus = document.getElementById("evalStatus");

// KPI elements
const kpiLlmAcc = document.getElementById("kpiLlmAcc");
const kpiLlmSub = document.getElementById("kpiLlmSub");
const kpiHumanAcc = document.getElementById("kpiHumanAcc");
const kpiHumanSub = document.getElementById("kpiHumanSub");
const kpiEffAcc = document.getElementById("kpiEffAcc");
const kpiEffSub = document.getElementById("kpiEffSub");
const kpiAgree = document.getElementById("kpiAgree");
const kpiDisagreeSub = document.getElementById("kpiDisagreeSub");
const kpiTokens = document.getElementById("kpiTokens");
const kpiTokensSub = document.getElementById("kpiTokensSub");
const kpiLeak = document.getElementById("kpiLeak");
const kpiRetrievalSub = document.getElementById("kpiRetrievalSub");
const breakdownChips = document.getElementById("breakdownChips");

const filterButtons = document.querySelectorAll(".filter-chip");
const searchInput = document.getElementById("searchInput");
const itemsContainer = document.getElementById("itemsContainer");

let currentRun = null;
let activeFilter = "all";
let stopRequested = false;
let isBatchRunning = false;

function setHidden(el, hidden) {
  el.classList.toggle("hidden", hidden);
}

function showMsg(el, msg) {
  el.textContent = msg;
  setHidden(el, false);
}

function clearMsg(el) {
  el.textContent = "";
  setHidden(el, true);
}

function fmtPct(value) {
  return value === null || value === undefined ? "—" : `${value}%`;
}

function makeBadge(text, className) {
  const span = document.createElement("span");
  span.className = `badge ${className}`;
  span.textContent = text;
  return span;
}

function scoreLabel(score) {
  if (score === 1 || score === 1.0) return "PASS (1)";
  if (score === 0.5) return "PARTIAL (0.5)";
  if (score === 0 || score === 0.0) return "FAIL (0)";
  return "UNSCORED";
}

function scoreClass(score) {
  if (score === 1 || score === 1.0) return "badge-sens-public";
  if (score === 0.5) return "badge-admin";
  if (score === 0 || score === 0.0) return "badge-sens-confidential";
  return "badge-user";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function renderSummary(summary) {
  if (!summary) return;
  kpiLlmAcc.textContent = fmtPct(summary.llm_strict_accuracy_pct);
  kpiLlmSub.textContent = `${summary.evaluated_count} / ${summary.total_items} evaluated · Weighted: ${fmtPct(summary.llm_weighted_score_pct)}`;

  kpiHumanAcc.textContent = fmtPct(summary.human_strict_accuracy_pct);
  kpiHumanSub.textContent = `${summary.human_reviewed_count} reviewed · Weighted: ${fmtPct(summary.human_weighted_score_pct)}`;

  kpiEffAcc.textContent = fmtPct(summary.effective_strict_accuracy_pct);
  kpiEffSub.textContent = `Weighted: ${fmtPct(summary.effective_weighted_score_pct)} (human overrides LLM)`;

  kpiAgree.textContent = fmtPct(summary.agreement_pct);
  kpiDisagreeSub.textContent = `${summary.disagreement_count} disagreement(s) · ${summary.agreement_count} match(es)`;

  const bt = summary.by_type || {};
  const singleAvg = bt.single ? bt.single.avg_rag_tokens : 0;
  const compAvg = bt.compound ? bt.compound.avg_rag_tokens : 0;
  kpiTokens.textContent = summary.evaluated_count ? String(summary.avg_rag_tokens_per_query) : "—";
  kpiTokensSub.textContent = `Single: ${singleAvg} · Compound: ${compAvg} · Judge: ${summary.judge_total_tokens}`;

  kpiLeak.textContent = summary.acl_checked_count
    ? `${summary.acl_leak_count} / ${summary.acl_checked_count}`
    : "—";
  kpiLeak.classList.toggle("text-danger", summary.acl_leak_count > 0);
  const recallTxt = fmtPct(summary.recall_at_k_pct);
  const mrrTxt = summary.mrr === null || summary.mrr === undefined ? "—" : String(summary.mrr);
  kpiRetrievalSub.textContent = `Recall@K: ${recallTxt} · MRR: ${mrrTxt} · p95: ${summary.latency_p95_ms}ms`;

  breakdownChips.replaceChildren();
  for (const qtype of ["single", "compound", "blocked", "unanswerable"]) {
    const info = bt[qtype];
    if (!info) continue;
    const chip = document.createElement("div");
    chip.className = "breakdown-item";
    chip.textContent = `${qtype.toUpperCase()}: ${fmtPct(info.effective_strict_pct)} (${info.evaluated}/${info.total}) · avg ${info.avg_rag_tokens} tok`;
    breakdownChips.appendChild(chip);
  }
  const extra = document.createElement("div");
  extra.className = "breakdown-item";
  extra.textContent = `TOTAL RAG CALLS: ${summary.rag_llm_calls} · p50: ${summary.latency_p50_ms}ms`;
  breakdownChips.appendChild(extra);
}

function itemMatchesFilter(item) {
  const res = item.result;
  if (activeFilter === "pending" && res) return false;
  if (activeFilter === "disagree") {
    if (!res || res.human_score === null || res.human_score === undefined || res.llm_score === null) {
      return false;
    }
    if (Number(res.human_score) === Number(res.llm_score)) return false;
  }
  if (activeFilter === "failed") {
    if (!res) return false;
    const eff = res.human_score !== null && res.human_score !== undefined ? res.human_score : res.llm_score;
    if (eff === null || Number(eff) === 1) return false;
  }
  if (["single", "compound", "blocked", "unanswerable"].includes(activeFilter)) {
    if (item.query_type !== activeFilter) return false;
  }

  const q = searchInput.value.trim().toLowerCase();
  if (q) {
    const hay = `${item.id} ${item.department} ${item.question} ${item.expected_answer}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function buildReviewCard(item) {
  const res = item.result;
  const card = document.createElement("article");
  card.className = "card eval-card";
  card.id = `eval-card-${item.id}`;

  const disagrees =
    res &&
    res.human_score !== null &&
    res.human_score !== undefined &&
    res.llm_score !== null &&
    Number(res.human_score) !== Number(res.llm_score);
  if (disagrees) card.classList.add("eval-card-disagree");
  if (res && res.acl_leaked) card.classList.add("eval-card-leak");

  // Header metadata row
  const top = document.createElement("div");
  top.className = "eval-card-head";

  const tags = document.createElement("div");
  tags.className = "eval-tags";
  tags.appendChild(makeBadge(item.id, "badge-user"));
  tags.appendChild(makeBadge(item.query_type.toUpperCase(), "badge-sens-internal"));
  tags.appendChild(makeBadge(item.department.toUpperCase(), `badge-dept-${item.department}`));
  if (item.partial_answerable) tags.appendChild(makeBadge("PARTIAL", "badge-admin"));
  if (res && res.acl_leaked) tags.appendChild(makeBadge("ACL LEAK!", "badge-sens-confidential"));
  if (disagrees) tags.appendChild(makeBadge("DISAGREEMENT", "badge-admin"));
  top.appendChild(tags);

  const rightMeta = document.createElement("div");
  rightMeta.className = "eval-right-meta";
  if (res) {
    const stats = document.createElement("span");
    stats.className = "xsmall muted";
    stats.textContent = `${res.total_tokens} tok (${res.llm_calls} call${res.llm_calls === 1 ? "" : "s"}) · ${res.latency_ms}ms`;
    rightMeta.appendChild(stats);
  }
  const rerunBtn = document.createElement("button");
  rerunBtn.type = "button";
  rerunBtn.className = "btn btn-ghost btn-sm";
  rerunBtn.textContent = res ? "Re-run" : "Run";
  rerunBtn.disabled = isBatchRunning;
  rerunBtn.addEventListener("click", () => handleSingleRun(item.id, rerunBtn));
  rightMeta.appendChild(rerunBtn);
  top.appendChild(rightMeta);
  card.appendChild(top);

  // Question
  const qEl = document.createElement("p");
  qEl.className = "eval-question";
  qEl.textContent = item.question;
  card.appendChild(qEl);

  // Expected vs Actual grid
  const cmp = document.createElement("div");
  cmp.className = "eval-compare-grid";

  const expBox = document.createElement("div");
  expBox.className = "eval-box";
  const expLbl = document.createElement("div");
  expLbl.className = "answer-label";
  expLbl.textContent = "Expected Answer";
  expBox.appendChild(expLbl);
  const expTxt = document.createElement("p");
  expTxt.className = "eval-text";
  expTxt.textContent = item.expected_answer;
  expBox.appendChild(expTxt);
  const rubricTxt = document.createElement("p");
  rubricTxt.className = "xsmall muted eval-rubric";
  rubricTxt.textContent = `Rubric: ${item.grading_rubric || ""}`;
  expBox.appendChild(rubricTxt);
  cmp.appendChild(expBox);

  const actBox = document.createElement("div");
  actBox.className = "eval-box eval-box-actual";
  const actLbl = document.createElement("div");
  actLbl.className = "answer-label";
  actLbl.textContent = "System Output";
  actBox.appendChild(actLbl);
  const actTxt = document.createElement("p");
  actTxt.className = "eval-text";
  actTxt.textContent = res ? res.actual_answer : "Not executed yet.";
  actBox.appendChild(actTxt);
  if (res && Array.isArray(res.retrieved_sources) && res.retrieved_sources.length > 0) {
    const srcTxt = document.createElement("p");
    srcTxt.className = "xsmall muted eval-rubric";
    const hitMark = res.source_hit === true ? "Hit" : res.source_hit === false ? "Miss" : "N/A";
    srcTxt.textContent = `Retrieved (${hitMark}): ${res.retrieved_sources.join(", ")}`;
    actBox.appendChild(srcTxt);
  }
  cmp.appendChild(actBox);
  card.appendChild(cmp);

  // Scoring row (LLM Judge + Human Remark)
  if (res) {
    const scoreBar = document.createElement("div");
    scoreBar.className = "eval-score-bar";

    const llmCol = document.createElement("div");
    llmCol.className = "eval-llm-col";
    const llmHead = document.createElement("div");
    llmHead.className = "eval-score-head";
    const llmTitle = document.createElement("span");
    llmTitle.className = "xsmall muted";
    llmTitle.textContent = `LLM Judge (${res.judge_model || "gemini"}):`;
    llmHead.appendChild(llmTitle);
    llmHead.appendChild(makeBadge(scoreLabel(res.llm_score), scoreClass(res.llm_score)));
    llmCol.appendChild(llmHead);
    const reasonEl = document.createElement("p");
    reasonEl.className = "small muted";
    reasonEl.textContent = res.llm_reason || "";
    llmCol.appendChild(reasonEl);
    scoreBar.appendChild(llmCol);

    const humanCol = document.createElement("div");
    humanCol.className = "eval-human-col";
    const humanHead = document.createElement("div");
    humanHead.className = "eval-score-head";
    const hTitle = document.createElement("span");
    hTitle.className = "xsmall muted";
    hTitle.textContent = "Your Remark:";
    humanHead.appendChild(hTitle);
    humanHead.appendChild(makeBadge(scoreLabel(res.human_score), scoreClass(res.human_score)));
    humanCol.appendChild(humanHead);

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.maxLength = 500;
    noteInput.className = "eval-note-input";
    noteInput.placeholder = "Optional note (why you disagreed with AI judge)...";
    noteInput.value = res.human_note || "";

    const btnRow = document.createElement("div");
    btnRow.className = "eval-btn-row";
    for (const [label, value, cls] of [
      ["Pass (1)", 1, "btn-primary"],
      ["Partial (0.5)", 0.5, "btn-amber"],
      ["Fail (0)", 0, "btn-danger"],
      ["Clear", null, "btn-ghost"],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${cls} btn-sm`;
      b.textContent = label;
      b.addEventListener("click", () => handleRemark(item.id, value, noteInput.value, btnRow));
      btnRow.appendChild(b);
    }

    humanCol.appendChild(btnRow);
    humanCol.appendChild(noteInput);
    scoreBar.appendChild(humanCol);
    card.appendChild(scoreBar);
  }

  return card;
}

function renderItems() {
  itemsContainer.replaceChildren();
  if (!currentRun) return;
  const visible = currentRun.items.filter(itemMatchesFilter);
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No questions match the current filter.";
    itemsContainer.appendChild(empty);
    return;
  }
  for (const item of visible) {
    itemsContainer.appendChild(buildReviewCard(item));
  }
}

function updateItemInState(itemId, result, summary) {
  const entry = currentRun.items.find((x) => x.id === itemId);
  if (entry) entry.result = result;
  currentRun.summary = summary;
  renderSummary(summary);
  renderItems();
}

async function handleRemark(itemId, score, note, btnRow) {
  clearMsg(evalError);
  const buttons = btnRow.querySelectorAll("button");
  for (const b of buttons) b.disabled = true;
  try {
    const data = await window.Api.remarkEvalItem(currentRun.run_id, itemId, score, note);
    updateItemInState(itemId, data.result, data.summary);
  } catch (err) {
    showMsg(evalError, err.message || "Failed to save your remark.");
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

async function handleSingleRun(itemId, btn) {
  clearMsg(evalError);
  btn.disabled = true;
  showMsg(evalStatus, `Running ${itemId} (RAG + LLM judge)...`);
  try {
    const data = await window.Api.runEvalItem(currentRun.run_id, itemId, false);
    updateItemInState(itemId, data.result, data.summary);
    clearMsg(evalStatus);
  } catch (err) {
    showMsg(evalError, err.message || `Failed evaluating ${itemId}.`);
    btn.disabled = false;
    clearMsg(evalStatus);
  }
}

async function runPendingBatch() {
  if (!currentRun || isBatchRunning) return;
  const pending = currentRun.items.filter((item) => !item.result);
  if (pending.length === 0) {
    showMsg(evalStatus, "All 80 questions are already evaluated in this run.");
    return;
  }

  const delayMs = Math.max(0, Number.parseInt(delayInput.value, 10) || 0) * 1000;
  stopRequested = false;
  isBatchRunning = true;
  setHidden(runPendingBtn, true);
  setHidden(stopRunBtn, false);
  clearMsg(evalError);
  renderItems();

  for (let i = 0; i < pending.length; i += 1) {
    if (stopRequested) {
      showMsg(evalStatus, `Paused after ${i} of ${pending.length} pending item(s). Progress is saved.`);
      break;
    }
    const item = pending[i];
    showMsg(evalStatus, `Evaluating ${item.id} (${i + 1} / ${pending.length} pending)...`);
    try {
      const data = await window.Api.runEvalItem(currentRun.run_id, item.id, true);
      updateItemInState(item.id, data.result, data.summary);
    } catch (err) {
      showMsg(evalError, `Stopped at ${item.id}: ${err.message}`);
      break;
    }
    if (i < pending.length - 1 && delayMs > 0 && !stopRequested) {
      await sleep(delayMs);
    }
  }

  if (!stopRequested && currentRun.items.every((item) => Boolean(item.result))) {
    showMsg(evalStatus, "Evaluation complete! Review and remark any answers below.");
  }
  isBatchRunning = false;
  setHidden(runPendingBtn, false);
  setHidden(stopRunBtn, true);
  renderItems();
}

async function loadRun(runId) {
  const cleanId = String(runId || "").trim();
  if (!cleanId) return;
  clearMsg(evalError);
  try {
    const data = await window.Api.getEvalRun(cleanId);
    currentRun = data;
    renderSummary(data.summary);
    renderItems();
  } catch (err) {
    showMsg(evalError, err.message || "Failed to load evaluation run.");
  }
}

async function loadRunList() {
  const data = await window.Api.listEvalRuns();
  if (data.judge_model) {
    judgeModelLabel.textContent = `Judge: ${data.judge_model}`;
  }
  existingRunsList.replaceChildren();
  for (const name of data.runs || []) {
    const opt = document.createElement("option");
    opt.value = name;
    existingRunsList.appendChild(opt);
  }
}

for (const btn of filterButtons) {
  btn.addEventListener("click", () => {
    activeFilter = btn.dataset.filter;
    for (const b of filterButtons) b.classList.toggle("active", b === btn);
    renderItems();
  });
}

searchInput.addEventListener("input", renderItems);
loadRunBtn.addEventListener("click", () => loadRun(runIdInput.value));
runPendingBtn.addEventListener("click", runPendingBatch);
stopRunBtn.addEventListener("click", () => {
  stopRequested = true;
});

logoutBtn.addEventListener("click", async () => {
  try {
    await window.Api.logout();
  } finally {
    window.location.replace("./admin.html");
  }
});

async function bootstrap() {
  try {
    const data = await window.Api.getCurrentUser();
    if (data.user.role !== "admin") {
      window.location.replace("./index.html");
      return;
    }
    adminAvatar.textContent = String(data.user.email || "AD").slice(0, 2).toUpperCase();
    adminEmail.textContent = data.user.email;
    setHidden(evalShell, false);
    await loadRunList();
    await loadRun(runIdInput.value);
  } catch {
    window.location.replace("./admin.html");
  }
}

bootstrap();

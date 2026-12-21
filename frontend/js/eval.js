"use strict";

const evalShell = document.getElementById("evalShell");
const adminAvatar = document.getElementById("adminAvatar");
const adminEmail = document.getElementById("adminEmail");
const judgeModelLabel = document.getElementById("judgeModelLabel");
const logoutBtn = document.getElementById("logoutBtn");

const runPendingBtn = document.getElementById("runPendingBtn");
const stopRunBtn = document.getElementById("stopRunBtn");
const evalError = document.getElementById("evalError");

// Configured silently in the background (override via ?run=<id> if needed)
const DEFAULT_RUN_ID = "before_v3_hybrid_rerank_decomp";
const ACTIVE_RUN_ID = new URLSearchParams(window.location.search).get("run") || DEFAULT_RUN_ID;
const BACKGROUND_DELAY_MS = 4000;

// Background worker bar
const workerBar = document.getElementById("workerBar");
const workerDot = document.getElementById("workerDot");
const workerText = document.getElementById("workerText");
const workerCounts = document.getElementById("workerCounts");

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

// View switcher
const tabQueueBtn = document.getElementById("tabQueueBtn");
const tabListBtn = document.getElementById("tabListBtn");
const queueView = document.getElementById("queueView");
const listView = document.getElementById("listView");

// One-by-one queue elements
const queuePosition = document.getElementById("queuePosition");
const queueStateBadge = document.getElementById("queueStateBadge");
const autoAdvanceToggle = document.getElementById("autoAdvanceToggle");
const prevItemBtn = document.getElementById("prevItemBtn");
const nextItemBtn = document.getElementById("nextItemBtn");
const nextUnreviewedBtn = document.getElementById("nextUnreviewedBtn");
const queueMap = document.getElementById("queueMap");
const activeReviewStage = document.getElementById("activeReviewStage");

// List view elements
const filterButtons = document.querySelectorAll(".filter-chip");
const searchInput = document.getElementById("searchInput");
const itemsContainer = document.getElementById("itemsContainer");

let currentRun = null;
let viewMode = "queue"; // "queue" | "list"
let activeFilter = "all";
let activeIndex = 0;
let stopRequested = false;
let isBatchRunning = false;
let runningItemId = null;
let lastWorkerMessage = "";
let noteDrafts = Object.create(null);

function setHidden(el, hidden) {
  el.classList.toggle("hidden", hidden);
}

function showError(msg) {
  evalError.textContent = msg;
  setHidden(evalError, false);
}

function clearError() {
  evalError.textContent = "";
  setHidden(evalError, true);
}

function fmtPct(value) {
  return value === null || value === undefined ? "—" : `${value}%`;
}

function fmtMillions(tokens, tokensM) {
  const num = tokensM !== undefined && tokensM !== null ? Number(tokensM) : Number(tokens || 0) / 1_000_000;
  return `${num.toFixed(6)}M`;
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

function hasHumanScore(res) {
  return Boolean(res && res.human_score !== null && res.human_score !== undefined);
}

function getQueueStatus(item) {
  if (runningItemId === item.id) return "running";
  const res = item.result;
  if (!res) return "pending";
  if (res.acl_leaked) return "fail";
  if (hasHumanScore(res)) {
    const hs = Number(res.human_score);
    if (hs === 1) return "pass";
    if (hs === 0.5) return "partial";
    return "fail";
  }
  return "ready";
}

function getStatusLabel(status) {
  if (status === "running") return ["Running in BG", "badge-sens-internal"];
  if (status === "pending") return ["Queued", "badge-user"];
  if (status === "ready") return ["Ready for Review", "badge-admin"];
  if (status === "pass") return ["Reviewed: Pass", "badge-sens-public"];
  if (status === "partial") return ["Reviewed: Partial", "badge-admin"];
  return ["Reviewed: Fail / Leak", "badge-sens-confidential"];
}

// Interruptible sleep so Pause / Stop reacts within ~200ms during rate-limit waits
async function interruptibleSleep(totalMs) {
  let remaining = totalMs;
  while (remaining > 0 && !stopRequested) {
    const chunk = Math.min(200, remaining);
    await new Promise((resolve) => setTimeout(resolve, chunk));
    remaining -= chunk;
  }
}

function getQueueCounts() {
  if (!currentRun) return { total: 0, evaluated: 0, reviewed: 0, ready: 0, pending: 0 };
  let evaluated = 0;
  let reviewed = 0;
  for (const item of currentRun.items) {
    if (item.result) {
      evaluated += 1;
      if (hasHumanScore(item.result)) reviewed += 1;
    }
  }
  const total = currentRun.items.length;
  return {
    total,
    evaluated,
    reviewed,
    ready: evaluated - reviewed,
    pending: total - evaluated,
  };
}

function renderWorkerBar() {
  if (!currentRun) {
    setHidden(workerBar, true);
    return;
  }
  const counts = getQueueCounts();
  const done = counts.total > 0 && counts.pending === 0 && !isBatchRunning;
  const shouldShow = isBatchRunning || Boolean(lastWorkerMessage) || counts.evaluated > 0;
  setHidden(workerBar, !shouldShow);
  workerBar.classList.toggle("is-done", done);
  workerDot.classList.toggle("pulsing", isBatchRunning);
  workerDot.classList.toggle("done", done);

  if (isBatchRunning) {
    workerText.textContent = lastWorkerMessage || "Background worker running...";
  } else if (lastWorkerMessage) {
    workerText.textContent = lastWorkerMessage;
  } else if (done) {
    workerText.textContent = "All questions evaluated. Complete your review below.";
  } else {
    workerText.textContent = "Background worker idle. Click Start Background Eval to begin.";
  }

  workerCounts.textContent =
    `${counts.ready} awaiting review · ${counts.reviewed} reviewed · ${counts.pending} queued (${counts.total} total)`;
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
  const totalM = fmtMillions(summary.rag_total_tokens, summary.rag_total_tokens_m);
  kpiTokensSub.textContent = `Total: ${totalM} · Single: ${singleAvg} · Compound: ${compAvg} · Judge: ${summary.judge_total_tokens}`;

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
    chip.textContent = `${qtype.toUpperCase()}: ${fmtPct(info.effective_strict_pct)} (${info.evaluated}/${info.total})`;
    breakdownChips.appendChild(chip);
  }
}

function renderQueueMap() {
  queueMap.replaceChildren();
  if (!currentRun || currentRun.items.length === 0) {
    queuePosition.textContent = "No items loaded";
    return;
  }

  activeIndex = Math.max(0, Math.min(activeIndex, currentRun.items.length - 1));
  const activeItem = currentRun.items[activeIndex];
  const activeStatus = getQueueStatus(activeItem);
  queuePosition.textContent = `${activeItem.id} · Question ${activeIndex + 1} of ${currentRun.items.length}`;
  const [label, badgeCls] = getStatusLabel(activeStatus);
  queueStateBadge.className = `badge ${badgeCls}`;
  queueStateBadge.textContent = label;

  prevItemBtn.disabled = activeIndex <= 0;
  nextItemBtn.disabled = activeIndex >= currentRun.items.length - 1;

  for (let i = 0; i < currentRun.items.length; i += 1) {
    const item = currentRun.items[i];
    const st = getQueueStatus(item);
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `queue-pill status-${st}${i === activeIndex ? " is-active" : ""}`;
    pill.textContent = String(i + 1);
    pill.title = `${item.id} (${item.query_type}) — ${getStatusLabel(st)[0]}`;
    pill.addEventListener("click", () => {
      activeIndex = i;
      renderQueueMap();
      renderActiveStage();
    });
    queueMap.appendChild(pill);
  }
}

function findNextUnreviewedIndex(startIdx) {
  if (!currentRun || currentRun.items.length === 0) return -1;
  const total = currentRun.items.length;

  // Prefer the next item that is already evaluated and waiting for human remark
  for (let offset = 1; offset <= total; offset += 1) {
    const idx = (startIdx + offset) % total;
    const item = currentRun.items[idx];
    if (item.result && !hasHumanScore(item.result)) return idx;
  }
  return -1;
}

function advanceAfterRemark(fromIdx) {
  if (!autoAdvanceToggle.checked || !currentRun) return;
  const nextReady = findNextUnreviewedIndex(fromIdx);
  if (nextReady !== -1) {
    activeIndex = nextReady;
    return;
  }
  // If we're caught up while the background worker runs, step to the next item so it auto-fills on arrival
  if (fromIdx + 1 < currentRun.items.length) {
    activeIndex = fromIdx + 1;
  }
}

function renderActiveStage() {
  activeReviewStage.replaceChildren();
  if (!currentRun || currentRun.items.length === 0) return;

  const item = currentRun.items[activeIndex];
  const res = item.result;
  const card = document.createElement("article");
  card.className = "card stage-card";
  card.id = `stage-card-${item.id}`;

  const disagrees =
    res && hasHumanScore(res) && res.llm_score !== null && Number(res.human_score) !== Number(res.llm_score);
  if (disagrees) card.classList.add("eval-card-disagree");
  if (res && res.acl_leaked) card.classList.add("eval-card-leak");

  // Header metadata row
  const head = document.createElement("div");
  head.className = "eval-card-head";

  const tags = document.createElement("div");
  tags.className = "eval-tags";
  tags.appendChild(makeBadge(item.id, "badge-user"));
  tags.appendChild(makeBadge(item.query_type.toUpperCase(), "badge-sens-internal"));
  tags.appendChild(makeBadge(item.department.toUpperCase(), `badge-dept-${item.department}`));
  tags.appendChild(makeBadge(`Role: ${item.role}`, "badge-user"));
  if (item.partial_answerable) tags.appendChild(makeBadge("PARTIAL", "badge-admin"));
  if (res && res.acl_leaked) tags.appendChild(makeBadge("ACL LEAK!", "badge-sens-confidential"));
  if (disagrees) tags.appendChild(makeBadge("DISAGREEMENT", "badge-admin"));
  head.appendChild(tags);

  const rightMeta = document.createElement("div");
  rightMeta.className = "eval-right-meta";
  if (res) {
    const stats = document.createElement("span");
    stats.className = "xsmall muted";
    stats.textContent = `${res.total_tokens} tok (${fmtMillions(res.total_tokens, res.total_tokens_m)}, ${res.llm_calls} call${res.llm_calls === 1 ? "" : "s"}) · ${res.latency_ms}ms`;
    rightMeta.appendChild(stats);
  }
  const rerunBtn = document.createElement("button");
  rerunBtn.type = "button";
  rerunBtn.className = "btn btn-ghost btn-sm";
  rerunBtn.textContent = res ? "Re-run this query" : "Run this query now";
  rerunBtn.disabled = isBatchRunning;
  rerunBtn.addEventListener("click", () => handleSingleRun(item.id, rerunBtn));
  rightMeta.appendChild(rerunBtn);
  head.appendChild(rightMeta);
  card.appendChild(head);

  // 1. Query
  const qWrap = document.createElement("div");
  qWrap.className = "stage-question-box";
  const qLabel = document.createElement("div");
  qLabel.className = "stage-step-label";
  qLabel.textContent = "1. Query";
  qWrap.appendChild(qLabel);
  const qText = document.createElement("p");
  qText.className = "stage-question-text";
  qText.textContent = item.question;
  qWrap.appendChild(qText);
  card.appendChild(qWrap);

  // 2. Correct Output vs 3. RAG Output
  const cmp = document.createElement("div");
  cmp.className = "eval-compare-grid";

  const expBox = document.createElement("div");
  expBox.className = "eval-box";
  const expLbl = document.createElement("div");
  expLbl.className = "stage-step-label";
  expLbl.textContent = "2. Correct / Expected Output";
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
  actLbl.className = "stage-step-label";
  actLbl.textContent = "3. RAG System Output";
  actBox.appendChild(actLbl);

  if (!res) {
    const waitBox = document.createElement("div");
    waitBox.className = "stage-wait-box";
    if (runningItemId === item.id) {
      const spin = document.createElement("span");
      spin.className = "api-loader-spinner";
      waitBox.appendChild(spin);
      const waitTxt = document.createElement("span");
      waitTxt.className = "small";
      waitTxt.textContent = "Running RAG + LLM judge in the background right now...";
      waitBox.appendChild(waitTxt);
    } else {
      const waitTxt = document.createElement("span");
      waitTxt.className = "small";
      waitTxt.textContent = isBatchRunning
        ? "Queued in background worker — this will appear automatically when ready."
        : "Not evaluated yet. Click Start Background Eval (or Run this query now).";
      waitBox.appendChild(waitTxt);
    }
    actBox.appendChild(waitBox);
  } else {
    const actTxt = document.createElement("p");
    actTxt.className = "eval-text";
    actTxt.textContent = res.actual_answer;
    actBox.appendChild(actTxt);
    if (Array.isArray(res.retrieved_sources) && res.retrieved_sources.length > 0) {
      const srcTxt = document.createElement("p");
      srcTxt.className = "xsmall muted eval-rubric";
      const hitMark = res.source_hit === true ? "Hit" : res.source_hit === false ? "Miss" : "N/A";
      srcTxt.textContent = `Retrieved (${hitMark}): ${res.retrieved_sources.join(", ")}`;
      actBox.appendChild(srcTxt);
    }
  }
  cmp.appendChild(actBox);
  card.appendChild(cmp);

  // 4. LLM Evaluation & 5. Your Evaluation
  if (res) {
    const scoreBar = document.createElement("div");
    scoreBar.className = "eval-score-bar";

    const llmCol = document.createElement("div");
    llmCol.className = "eval-llm-col";
    const llmStep = document.createElement("div");
    llmStep.className = "stage-step-label";
    llmStep.textContent = "4. LLM Evaluation";
    llmCol.appendChild(llmStep);

    const llmHead = document.createElement("div");
    llmHead.className = "eval-score-head";
    llmHead.appendChild(makeBadge(scoreLabel(res.llm_score), scoreClass(res.llm_score)));
    const llmMeta = document.createElement("span");
    llmMeta.className = "xsmall muted";
    llmMeta.textContent = `${res.judge_model || "gemini"} · ${res.judge_total_tokens || 0} tok (${fmtMillions(res.judge_total_tokens, res.judge_total_tokens_m)})`;
    llmHead.appendChild(llmMeta);
    llmCol.appendChild(llmHead);

    const reasonEl = document.createElement("p");
    reasonEl.className = "small muted";
    reasonEl.textContent = res.llm_reason || "";
    llmCol.appendChild(reasonEl);
    scoreBar.appendChild(llmCol);

    const humanCol = document.createElement("div");
    humanCol.className = "eval-human-col";
    const humanStep = document.createElement("div");
    humanStep.className = "stage-step-label";
    humanStep.textContent = "5. Your Evaluation";
    humanCol.appendChild(humanStep);

    const humanHead = document.createElement("div");
    humanHead.className = "eval-score-head";
    humanHead.appendChild(makeBadge(scoreLabel(res.human_score), scoreClass(res.human_score)));
    const saveStatus = document.createElement("span");
    saveStatus.className = "stage-save-note";
    saveStatus.textContent = hasHumanScore(res) ? "Saved" : "";
    humanHead.appendChild(saveStatus);
    humanCol.appendChild(humanHead);

    const noteInput = document.createElement("textarea");
    noteInput.maxLength = 500;
    noteInput.className = "stage-note-area";
    noteInput.placeholder = "Add your remark or reason (especially if you disagree with the AI judge)...";
    noteInput.value = Object.prototype.hasOwnProperty.call(noteDrafts, item.id)
      ? noteDrafts[item.id]
      : (res.human_note || "");
    noteInput.addEventListener("input", () => {
      noteDrafts[item.id] = noteInput.value;
    });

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
      b.addEventListener("click", () =>
        handleRemark(item.id, value, noteInput.value, btnRow, saveStatus, value !== null)
      );
      btnRow.appendChild(b);
    }

    humanCol.appendChild(noteInput);
    humanCol.appendChild(btnRow);
    scoreBar.appendChild(humanCol);
    card.appendChild(scoreBar);
  }

  activeReviewStage.appendChild(card);
}

function itemMatchesFilter(item) {
  const res = item.result;
  if (activeFilter === "pending" && res) return false;
  if (activeFilter === "unreviewed" && (!res || hasHumanScore(res))) return false;
  if (activeFilter === "disagree") {
    if (!res || !hasHumanScore(res) || res.llm_score === null) return false;
    if (Number(res.human_score) === Number(res.llm_score)) return false;
  }
  if (activeFilter === "failed") {
    if (!res) return false;
    const eff = hasHumanScore(res) ? res.human_score : res.llm_score;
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

function buildCompactListCard(item, indexInRun) {
  const res = item.result;
  const card = document.createElement("article");
  card.className = "card eval-card";

  const disagrees =
    res && hasHumanScore(res) && res.llm_score !== null && Number(res.human_score) !== Number(res.llm_score);
  if (disagrees) card.classList.add("eval-card-disagree");
  if (res && res.acl_leaked) card.classList.add("eval-card-leak");

  const top = document.createElement("div");
  top.className = "eval-card-head";

  const tags = document.createElement("div");
  tags.className = "eval-tags";
  tags.appendChild(makeBadge(item.id, "badge-user"));
  tags.appendChild(makeBadge(item.query_type.toUpperCase(), "badge-sens-internal"));
  tags.appendChild(makeBadge(item.department.toUpperCase(), `badge-dept-${item.department}`));
  if (res) {
    tags.appendChild(makeBadge(`LLM: ${scoreLabel(res.llm_score)}`, scoreClass(res.llm_score)));
    if (hasHumanScore(res)) {
      tags.appendChild(makeBadge(`You: ${scoreLabel(res.human_score)}`, scoreClass(res.human_score)));
    }
  } else {
    tags.appendChild(makeBadge(runningItemId === item.id ? "Running" : "Queued", "badge-user"));
  }
  if (res && res.acl_leaked) tags.appendChild(makeBadge("ACL LEAK!", "badge-sens-confidential"));
  top.appendChild(tags);

  const rightMeta = document.createElement("div");
  rightMeta.className = "eval-right-meta";
  if (res) {
    const stats = document.createElement("span");
    stats.className = "xsmall muted";
    stats.textContent = `${res.total_tokens} tok (${fmtMillions(res.total_tokens, res.total_tokens_m)})`;
    rightMeta.appendChild(stats);
  }
  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "btn btn-primary btn-sm";
  openBtn.textContent = "Review";
  openBtn.addEventListener("click", () => {
    activeIndex = indexInRun;
    setViewMode("queue");
  });
  rightMeta.appendChild(openBtn);
  top.appendChild(rightMeta);
  card.appendChild(top);

  const qEl = document.createElement("p");
  qEl.className = "eval-question";
  qEl.textContent = item.question;
  card.appendChild(qEl);

  return card;
}

function renderList() {
  itemsContainer.replaceChildren();
  if (!currentRun) return;
  let rendered = 0;
  for (let i = 0; i < currentRun.items.length; i += 1) {
    const item = currentRun.items[i];
    if (!itemMatchesFilter(item)) continue;
    itemsContainer.appendChild(buildCompactListCard(item, i));
    rendered += 1;
  }
  if (rendered === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No questions match the current filter.";
    itemsContainer.appendChild(empty);
  }
}

function setViewMode(mode) {
  viewMode = mode;
  const isQueue = mode === "queue";
  tabQueueBtn.classList.toggle("active", isQueue);
  tabQueueBtn.setAttribute("aria-selected", String(isQueue));
  tabListBtn.classList.toggle("active", !isQueue);
  tabListBtn.setAttribute("aria-selected", String(!isQueue));
  setHidden(queueView, !isQueue);
  setHidden(listView, isQueue);
  if (isQueue) {
    renderQueueMap();
    renderActiveStage();
  } else {
    renderList();
  }
}

function applyRunUpdate(itemId, result, summary, options = { redrawStageIfMatch: true }) {
  const idx = currentRun.items.findIndex((x) => x.id === itemId);
  const previousHadResult = idx !== -1 && Boolean(currentRun.items[idx].result);
  if (idx !== -1) currentRun.items[idx].result = result;
  currentRun.summary = summary;

  renderSummary(summary);
  renderWorkerBar();
  renderQueueMap();

  if (viewMode === "list") {
    renderList();
  } else if (options.redrawStageIfMatch && idx === activeIndex && !previousHadResult) {
    // Only redraw active card automatically when it was waiting for this background result
    renderActiveStage();
  }
}

async function handleRemark(itemId, score, note, btnRow, saveStatus, allowAutoAdvance) {
  clearError();
  const buttons = btnRow.querySelectorAll("button");
  for (const b of buttons) b.disabled = true;
  saveStatus.textContent = "Saving...";
  const idxAtSave = currentRun.items.findIndex((x) => x.id === itemId);

  try {
    const data = await window.Api.remarkEvalItem(currentRun.run_id, itemId, score, note, true);
    delete noteDrafts[itemId];
    if (idxAtSave !== -1) currentRun.items[idxAtSave].result = data.result;
    currentRun.summary = data.summary;

    renderSummary(data.summary);
    renderWorkerBar();
    if (allowAutoAdvance && idxAtSave === activeIndex) {
      advanceAfterRemark(idxAtSave);
    }
    renderQueueMap();
    if (viewMode === "queue") renderActiveStage();
    else renderList();
  } catch (err) {
    saveStatus.textContent = "";
    showError(err.message || "Failed to save your evaluation.");
    for (const b of buttons) b.disabled = false;
  }
}

async function handleSingleRun(itemId, btn) {
  if (isBatchRunning) return;
  clearError();
  btn.disabled = true;
  runningItemId = itemId;
  lastWorkerMessage = `Running ${itemId}...`;
  renderWorkerBar();
  renderQueueMap();
  renderActiveStage();

  try {
    const data = await window.Api.runEvalItem(currentRun.run_id, itemId, true);
    runningItemId = null;
    lastWorkerMessage = `Finished ${itemId}.`;
    const idx = currentRun.items.findIndex((x) => x.id === itemId);
    if (idx !== -1) currentRun.items[idx].result = data.result;
    currentRun.summary = data.summary;
    renderSummary(data.summary);
    renderWorkerBar();
    renderQueueMap();
    if (viewMode === "queue") renderActiveStage();
    else renderList();
  } catch (err) {
    runningItemId = null;
    lastWorkerMessage = "";
    showError(err.message || `Failed evaluating ${itemId}.`);
    renderWorkerBar();
    renderQueueMap();
    renderActiveStage();
  }
}

async function runPendingBackground() {
  if (!currentRun || isBatchRunning) return;
  const pending = currentRun.items.filter((item) => !item.result);
  if (pending.length === 0) {
    lastWorkerMessage = "All 80 questions are already evaluated in this run.";
    renderWorkerBar();
    return;
  }

  const delayMs = BACKGROUND_DELAY_MS;
  stopRequested = false;
  isBatchRunning = true;
  setHidden(runPendingBtn, true);
  setHidden(stopRunBtn, false);
  clearError();

  // Keep user's current activeIndex intact; if active card has a pending button, re-render to show live state
  if (viewMode === "queue") renderActiveStage();

  let completed = 0;
  for (let i = 0; i < pending.length; i += 1) {
    if (stopRequested) {
      lastWorkerMessage = `Paused after ${completed} of ${pending.length} queued item(s). Progress is saved.`;
      break;
    }
    const item = pending[i];
    runningItemId = item.id;
    lastWorkerMessage = `Background: evaluating ${item.id} (${i + 1} / ${pending.length} queued)...`;
    renderWorkerBar();
    renderQueueMap();
    if (viewMode === "queue" && currentRun.items[activeIndex].id === item.id) {
      renderActiveStage();
    }

    try {
      const data = await window.Api.runEvalItem(currentRun.run_id, item.id, true);
      completed += 1;
      runningItemId = null;
      applyRunUpdate(item.id, data.result, data.summary, { redrawStageIfMatch: true });
    } catch (err) {
      runningItemId = null;
      lastWorkerMessage = `Stopped at ${item.id} due to error.`;
      showError(`Background eval stopped at ${item.id}: ${err.message}`);
      break;
    }

    if (i < pending.length - 1 && delayMs > 0 && !stopRequested) {
      lastWorkerMessage = `Background: waiting ${Math.round(delayMs / 1000)}s before ${pending[i + 1].id}...`;
      renderWorkerBar();
      await interruptibleSleep(delayMs);
    }
  }

  runningItemId = null;
  isBatchRunning = false;
  setHidden(runPendingBtn, false);
  setHidden(stopRunBtn, true);

  if (!stopRequested && currentRun.items.every((item) => Boolean(item.result))) {
    lastWorkerMessage = "Background evaluation complete! Finish reviewing any remaining items below.";
  }
  renderWorkerBar();
  renderQueueMap();
  if (viewMode === "queue" && !currentRun.items[activeIndex].result) {
    renderActiveStage();
  } else if (viewMode === "queue") {
    // Re-enable Re-run button without wiping any unsaved note draft
    const activeBtn = activeReviewStage.querySelector(".eval-right-meta button");
    if (activeBtn) activeBtn.disabled = false;
  } else {
    renderList();
  }
}

async function loadRun(runId) {
  const cleanId = String(runId || "").trim();
  if (!cleanId) return;
  clearError();
  try {
    const data = await window.Api.getEvalRun(cleanId);
    currentRun = data;
    noteDrafts = Object.create(null);
    lastWorkerMessage = "";
    if (data.judge_model) {
      judgeModelLabel.textContent = `Judge: ${data.judge_model}`;
    }

    // Land automatically on the first evaluated-but-unreviewed item, or index 0
    const firstUnreviewed = data.items.findIndex((item) => item.result && !hasHumanScore(item.result));
    activeIndex = firstUnreviewed !== -1 ? firstUnreviewed : 0;

    renderSummary(data.summary);
    renderWorkerBar();
    renderQueueMap();
    if (viewMode === "queue") renderActiveStage();
    else renderList();
  } catch (err) {
    showError(err.message || "Failed to load evaluation run.");
  }
}

// Event bindings
tabQueueBtn.addEventListener("click", () => setViewMode("queue"));
tabListBtn.addEventListener("click", () => setViewMode("list"));

prevItemBtn.addEventListener("click", () => {
  if (!currentRun || activeIndex <= 0) return;
  activeIndex -= 1;
  renderQueueMap();
  renderActiveStage();
});

nextItemBtn.addEventListener("click", () => {
  if (!currentRun || activeIndex >= currentRun.items.length - 1) return;
  activeIndex += 1;
  renderQueueMap();
  renderActiveStage();
});

nextUnreviewedBtn.addEventListener("click", () => {
  if (!currentRun) return;
  const idx = findNextUnreviewedIndex(activeIndex);
  if (idx !== -1) {
    activeIndex = idx;
    renderQueueMap();
    renderActiveStage();
  } else {
    lastWorkerMessage = "No evaluated unreviewed items waiting right now.";
    renderWorkerBar();
  }
});

// Keyboard shortcuts for fast one-by-one reviewing (ignored while typing)
document.addEventListener("keydown", (event) => {
  if (viewMode !== "queue" || !currentRun) return;
  const tag = (event.target && event.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

  if (event.key === "ArrowLeft" && activeIndex > 0) {
    activeIndex -= 1;
    renderQueueMap();
    renderActiveStage();
    return;
  }
  if (event.key === "ArrowRight" && activeIndex < currentRun.items.length - 1) {
    activeIndex += 1;
    renderQueueMap();
    renderActiveStage();
    return;
  }

  const item = currentRun.items[activeIndex];
  if (!item || !item.result) return;
  const scoreMap = { "1": 1, "2": 0.5, "3": 0 };
  if (Object.prototype.hasOwnProperty.call(scoreMap, event.key)) {
    const btnRow = activeReviewStage.querySelector(".eval-btn-row");
    const saveStatus = activeReviewStage.querySelector(".stage-save-note");
    const noteEl = activeReviewStage.querySelector(".stage-note-area");
    if (btnRow && saveStatus && noteEl) {
      handleRemark(item.id, scoreMap[event.key], noteEl.value, btnRow, saveStatus, true);
    }
  }
});

for (const btn of filterButtons) {
  btn.addEventListener("click", () => {
    activeFilter = btn.dataset.filter;
    for (const b of filterButtons) b.classList.toggle("active", b === btn);
    renderList();
  });
}

searchInput.addEventListener("input", renderList);
runPendingBtn.addEventListener("click", runPendingBackground);
stopRunBtn.addEventListener("click", () => {
  stopRequested = true;
  lastWorkerMessage = "Pausing after current request finishes...";
  renderWorkerBar();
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
    await loadRun(ACTIVE_RUN_ID);
  } catch {
    window.location.replace("./admin.html");
  }
}

bootstrap();

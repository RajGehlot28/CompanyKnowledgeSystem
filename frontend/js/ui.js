"use strict";

/**
 * DOM helpers shared by the employee chat and the admin console.
 * Always use textContent here, never innerHTML: the text comes from users and the LLM.
 */
window.Ui = {
  setHidden(el, hidden) {
    if (el) el.classList.toggle("hidden", hidden);
  },

  makeBadge(text, className) {
    const span = document.createElement("span");
    span.className = `badge ${className}`;
    span.textContent = text;
    return span;
  },

  makeCopyButton(text) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chat-copy-btn";
    btn.textContent = "Copy";
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        window.setTimeout(() => { btn.textContent = "Copy"; }, 1400);
      } catch {
        btn.textContent = "Copy failed";
        window.setTimeout(() => { btn.textContent = "Copy"; }, 1400);
      }
    });
    return btn;
  },

  buildUserBubble(labelText, question) {
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble chat-bubble-user";
    const label = document.createElement("div");
    label.className = "chat-bubble-label";
    label.textContent = labelText;
    const body = document.createElement("p");
    body.className = "chat-bubble-body";
    body.textContent = question;
    bubble.appendChild(label);
    bubble.appendChild(body);
    return bubble;
  },

  buildAssistantBubble(answerText, isInsufficient) {
    const bubble = document.createElement("div");
    bubble.className = isInsufficient
      ? "chat-bubble chat-bubble-assistant insufficient"
      : "chat-bubble chat-bubble-assistant";

    const head = document.createElement("div");
    head.className = "chat-bubble-head";
    const meta = document.createElement("div");
    meta.className = "chat-assistant-meta";
    const aiDot = document.createElement("span");
    aiDot.className = "ai-dot";
    aiDot.setAttribute("aria-hidden", "true");
    aiDot.textContent = "EK";
    const label = document.createElement("div");
    label.className = "chat-bubble-label";
    label.textContent = "Knowledge Assistant";
    meta.appendChild(aiDot);
    meta.appendChild(label);
    head.appendChild(meta);
    if (answerText) head.appendChild(window.Ui.makeCopyButton(answerText));

    const body = document.createElement("div");
    body.className = "chat-bubble-body";
    body.textContent = answerText;
    bubble.appendChild(head);
    bubble.appendChild(body);
    return bubble;
  },

  bindChatComposer({ welcomeEl, inputEl, charCountEl, formEl, submitBtn }) {
    if (welcomeEl) {
      for (const chip of welcomeEl.querySelectorAll(".suggestion-chip")) {
        chip.addEventListener("click", () => {
          const prompt = chip.dataset.prompt || "";
          if (!prompt || submitBtn.disabled) return;
          inputEl.value = prompt;
          charCountEl.textContent = `${inputEl.value.length} / 2000`;
          formEl.requestSubmit();
        });
      }
    }
    inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!submitBtn.disabled && inputEl.value.trim()) {
          formEl.requestSubmit();
        }
      }
    });
  },
};

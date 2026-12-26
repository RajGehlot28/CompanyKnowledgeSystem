"""Splits compound questions and rewrites follow-ups into standalone search queries."""

from collections.abc import Sequence
from dataclasses import dataclass
import json
import re
from typing import Any

from app.guardrails import screen_question
from app.llm_service import LLMProvider, generate_with_usage
from app.logger import get_logger
from app.observability import ObservabilityManager, set_span_attributes
from app.query_text import normalize_question, small_talk_kind

logger = get_logger(__name__)

_MAX_HISTORY_MESSAGES = 10
_MAX_HISTORY_MSG_CHARS = 800

_COMPOUND_CUE_RE = re.compile(
    r"(?:\band\s+also\b|\bas\s+well\s+as\b|\balso\s+(?:tell|what|how|who|when|where|can|do|does|is|are)\b"
    r"|\badditionally\b|\bfurthermore\b|\bplus\s+(?:what|how|who|when|where|can|do|does|is|are)\b"
    r"|;\s+|\b(?:and|while)\s+(?:what|how|who|when|where|which|can|could|do|does|is|are)\b"
    r"|,\s*and\s+(?:what|how|who|when|where|which|can|could|do|does|is|are|if|whether)\b"
    r"|^\s*2[\.\)]\s+)",
    re.IGNORECASE | re.MULTILINE,
)

PLANNER_SYSTEM_PROMPT = """You are a query planner for an Enterprise RAG system.

Split a compound user question into short, independent, keyword-focused search sub-questions (max 5).
Rules:
1. Keep exact entity names, numbers, departments, product names, acronyms, and policy codes that belong to each item. Keep job titles exactly as written: "VP", "VP of Finance" and "VP Engineering" are different roles.
2. Fix obvious spelling mistakes and typos in ordinary words (for example "comapny" -> "company", "salery" -> "salary") so search and matching work cleanly.
3. Do NOT add filler words (such as "calendar date", "information about", or repeating a shared year like "2026" on every sub-question unless that specific item requires it). Keep each sub-question short and focused on the core entity and attribute.
4. Rewrite vague pronouns or shorthand into clear standalone terms for retrieval.
5. Do NOT invent extra questions or answer the question. Do NOT add the company name.
6. If the question actually asks only one thing, return it as a 1-item array.
7. Output ONLY valid JSON (no markdown fences):
{"sub_questions": ["sub-question 1", "sub-question 2"]}"""

MERGED_PLANNER_SYSTEM_PROMPT = """You are a query planner for an Enterprise RAG system with short-term session memory.

Using the Recent Conversation History and the Current User Question, do both tasks in ONE step:
1. Rewrite follow-up references, pronouns, or shorthand (such as "it", "that policy", "international", "what about probation?", or "compare them") into clear, standalone search queries.
2. If the current question asks multiple separate things, split it into short, independent, keyword-focused search sub-questions (max 5). If it asks only one thing, return a 1-item array.

Rules:
- Fix obvious spelling mistakes and typos in ordinary words (for example "comapny" -> "company", "salery" -> "salary") so search and matching work cleanly.
- If the current question starts a brand-new unrelated topic, IGNORE the old history and do NOT carry over unrelated entities.
- Keep exact entity names, numbers, departments, product names, acronyms, and policy codes. Keep job titles exactly as written: "VP", "VP of Finance" and "VP Engineering" are different roles.
- If the current question already stands on its own, keep its wording. Do NOT add the company name.
- Do NOT add filler words or answer the question.
- Output ONLY valid JSON (no markdown fences):
{"sub_questions": ["standalone query 1", "standalone query 2"]}"""


@dataclass(frozen=True)
class QueryPlan:
    """Search queries for one question, plus what the planner call cost."""

    sub_questions: list[str]
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    llm_calls: int = 0


def is_likely_compound_query(question: str) -> bool:
    """Cheap regex check so single questions can skip the planner LLM call."""
    cleaned = question.strip()
    if cleaned.count("?") >= 2:
        return True
    if _COMPOUND_CUE_RE.search(cleaned):
        return True
    # Catch 3+ comma-separated items inside one question (e.g. retention/policy matrices)
    if len(cleaned) >= 75 and cleaned.count(",") >= 2 and " and " in cleaned.lower():
        return True
    return False


def _normalize_history(history: Sequence[Any] | None) -> list[tuple[str, str]]:
    """Normalize dict or Pydantic ChatMessage items into bounded (role, content) pairs."""
    if not history:
        return []
    normalized: list[tuple[str, str]] = []
    for item in history[-_MAX_HISTORY_MESSAGES:]:
        if isinstance(item, dict):
            raw_role = str(item.get("role", "")).strip().lower()
            raw_content = str(item.get("content", "")).strip()
        else:
            raw_role = str(getattr(item, "role", "")).strip().lower()
            raw_content = str(getattr(item, "content", "")).strip()
        if raw_role not in {"user", "assistant"} or not raw_content:
            continue
        if len(raw_content) > _MAX_HISTORY_MSG_CHARS:
            raw_content = raw_content[: _MAX_HISTORY_MSG_CHARS - 3].rstrip() + "..."
        normalized.append((raw_role, raw_content))
    return normalized


def _drop_unusable_turns(history: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """Remove small talk and blocked questions together with their canned replies.

    The small-talk reply names the company, and the planner copies that into the
    query. Blocked questions stay in the chat archive and must not reach the LLM later.
    """
    kept: list[tuple[str, str]] = []
    skip_reply = False
    for role, content in history:
        if role == "user":
            skip_reply = (
                small_talk_kind(content) is not None or screen_question(content).action == "block"
            )
        if not skip_reply:
            kept.append((role, content))
    return kept


def _format_history(history: list[tuple[str, str]]) -> str:
    lines: list[str] = []
    for role, content in history:
        label = "User" if role == "user" else "Assistant"
        lines.append(f"{label}: {content}")
    return "\n".join(lines)


def _parse_sub_questions(raw: str, fallback: str, max_sub_questions: int) -> list[str]:
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.S).strip()

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, flags=re.S)
        if not match:
            return [fallback]
        try:
            parsed = json.loads(match.group(0))
        except json.JSONDecodeError:
            return [fallback]

    raw_list = parsed.get("sub_questions") if isinstance(parsed, dict) else None
    if not isinstance(raw_list, list):
        return [fallback]

    deduped: list[str] = []
    seen: set[str] = set()
    for item in raw_list:
        text = str(item or "").strip()
        key = text.lower()
        if not text or key in seen:
            continue
        seen.add(key)
        deduped.append(text)
        if len(deduped) >= max_sub_questions:
            break

    return deduped if deduped else [fallback]


async def plan_query(
    question: str,
    llm_provider: LLMProvider,
    history: Sequence[Any] | None = None,
    enabled: bool = True,
    max_sub_questions: int = 5,
    observability: ObservabilityManager | None = None,
    model_name: str = "",
    provider_name: str = "",
) -> QueryPlan:
    """Turn a question into search queries, using at most one LLM call."""
    obs = observability or ObservabilityManager.disabled()
    cleaned = normalize_question(question)
    clean_history = _drop_unusable_turns(_normalize_history(history))

    # Nothing to rewrite or split, so don't spend an LLM call
    if not clean_history and (not enabled or not is_likely_compound_query(cleaned)):
        with obs.start_span(
            "rag.plan_query",
            {
                "planner.skipped": True,
                "planner.has_history": False,
                "planner.sub_question_count": 1,
                "planner.sub_questions": [cleaned],
            },
            observation_type="span",
        ):
            return QueryPlan(sub_questions=[cleaned])

    cap = max(2, min(max_sub_questions, 5))
    if clean_history:
        system_prompt = MERGED_PLANNER_SYSTEM_PROMPT
        history_block = _format_history(clean_history)
        user_prompt = (
            f"Recent Conversation History:\n{history_block}\n\n"
            f"Current User Question:\n{cleaned}\n\n"
            f"Rewrite any follow-up references and split only if asking multiple separate things (1 to {cap} standalone queries, JSON only):"
        )
    else:
        system_prompt = PLANNER_SYSTEM_PROMPT
        user_prompt = f"User question:\n{cleaned}\n\nSplit into up to {cap} standalone sub-questions (JSON only):"

    with obs.start_span(
        "rag.plan_query",
        {
            "planner.skipped": False,
            "planner.has_history": bool(clean_history),
            "planner.history_len": len(clean_history),
            "gen_ai.system": provider_name or None,
            "gen_ai.provider.name": provider_name or None,
            "gen_ai.request.model": model_name or getattr(llm_provider, "model_name", ""),
            "input.value": cleaned,
        },
        observation_type="generation",
    ) as span:
        try:
            reply = await generate_with_usage(llm_provider, system_prompt, user_prompt)
        except Exception as exc:
            logger.warning("Query planner failed (%s); falling back to original question.", exc)
            set_span_attributes(span, {"planner.fallback": True, "planner.sub_questions": [cleaned]})
            return QueryPlan(sub_questions=[cleaned])

        sub_questions = _parse_sub_questions(reply.content, fallback=cleaned, max_sub_questions=cap)
        set_span_attributes(
            span,
            {
                "planner.sub_question_count": len(sub_questions),
                "planner.sub_questions": sub_questions,
                "output.value": sub_questions,
                "gen_ai.usage.input_tokens": reply.prompt_tokens,
                "gen_ai.usage.output_tokens": reply.completion_tokens,
                "gen_ai.usage.total_tokens": reply.total_tokens,
            },
        )
        return QueryPlan(
            sub_questions=sub_questions,
            prompt_tokens=reply.prompt_tokens,
            completion_tokens=reply.completion_tokens,
            total_tokens=reply.total_tokens,
            llm_calls=1,
        )

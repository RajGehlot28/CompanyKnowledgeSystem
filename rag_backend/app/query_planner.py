"""Bounded compound-query detection and single-call LLM decomposition + rewriting (V3)."""

from dataclasses import dataclass
import json
import re

from app.llm_service import LLMProvider, LLMResult
from app.logger import get_logger

logger = get_logger(__name__)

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
1. Keep exact entity names, numbers, departments, product names, and policy codes that belong to each item.
2. Do NOT add filler words (such as "calendar date", "information about", or repeating a shared year like "2026" on every sub-question unless that specific item requires it). Keep each sub-question short and focused on the core entity and attribute.
3. Rewrite vague pronouns or shorthand into clear standalone terms for retrieval.
4. Do NOT invent extra questions or answer the question.
5. If the question actually asks only one thing, return it as a 1-item array.
6. Output ONLY valid JSON (no markdown fences):
{"sub_questions": ["sub-question 1", "sub-question 2"]}"""


@dataclass(frozen=True)
class QueryPlan:
    """Planned retrieval sub-questions alongside planner LLM token usage."""

    sub_questions: list[str]
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    llm_calls: int = 0


def is_likely_compound_query(question: str) -> bool:
    """Fast local check so simple single questions skip the planner LLM call (saves tokens)."""
    cleaned = question.strip()
    if cleaned.count("?") >= 2:
        return True
    if _COMPOUND_CUE_RE.search(cleaned):
        return True
    # Catch 3+ comma-separated items inside one question (e.g. retention/policy matrices)
    if len(cleaned) >= 75 and cleaned.count(",") >= 2 and " and " in cleaned.lower():
        return True
    return False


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
    enabled: bool = True,
    max_sub_questions: int = 5,
) -> QueryPlan:
    """Return [question] for single queries, or 2..max_sub_questions for compound queries."""
    cleaned = question.strip()
    if not enabled or not is_likely_compound_query(cleaned):
        return QueryPlan(sub_questions=[cleaned])

    cap = max(2, min(max_sub_questions, 5))
    user_prompt = f"User question:\n{cleaned}\n\nSplit into up to {cap} standalone sub-questions (JSON only):"

    try:
        generate_with_usage = getattr(llm_provider, "generate_with_usage", None)
        if callable(generate_with_usage):
            res: LLMResult = await generate_with_usage(PLANNER_SYSTEM_PROMPT, user_prompt)
            raw_reply = res.content
            prompt_tokens = res.prompt_tokens
            completion_tokens = res.completion_tokens
            total_tokens = res.total_tokens
        else:
            raw_reply = await llm_provider.generate(PLANNER_SYSTEM_PROMPT, user_prompt)
            prompt_tokens = 0
            completion_tokens = 0
            total_tokens = 0
    except Exception as exc:
        logger.warning("Query planner failed (%s); falling back to original question.", exc)
        return QueryPlan(sub_questions=[cleaned])

    sub_questions = _parse_sub_questions(raw_reply, fallback=cleaned, max_sub_questions=cap)
    return QueryPlan(
        sub_questions=sub_questions,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        llm_calls=1,
    )

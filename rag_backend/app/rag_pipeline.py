"""Question answering over retrieved company documents."""

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass, field
import re
import time
from typing import Any

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.llm_service import LLMProvider, LLMResult, generate_with_usage
from app.logger import get_logger
from app.observability import ObservabilityManager, set_span_attributes
from app.qdrant_store import SearchHit
from app.query_planner import plan_query
from app.retriever import VectorRetriever
from app.schemas import AskResponse, Citation, UserRole

logger = get_logger(__name__)

COMPANY_NAME = "Acme Cloud Technologies"
_MAX_EXCERPT_LEN = 220
_CAPTURE_MAX_CHUNK_CHARS = 2000
_CAPTURE_TRUNCATED_SUFFIX = "[truncated]"
_BLOCK_SEPARATOR = "\n\n---\n\n"
_RETRIEVED_CONTEXT_ATTR = "langfuse.observation.metadata.retrieved_context"
_LLM_CONTEXT_ATTR = "langfuse.observation.metadata.llm_context"
_CAPTURE_ATTR_KEYS = frozenset({_RETRIEVED_CONTEXT_ATTR, _LLM_CONTEXT_ATTR})

_GREETING_ONLY_RE = re.compile(
    r"^(?:hi+|hy+|hey+|hello+|howdy|good\s+(?:morning|afternoon|evening)|greetings)"
    r"(?:\s+(?:there|team|bot|assistant|ai))?[!.\s,]*$",
    re.IGNORECASE,
)
_THANKS_ONLY_RE = re.compile(
    r"^(?:thanks?(?:\s+you)?(?:\s+so\s+much|\s+a\s+lot)?|ty|thx|bye|goodbye)[!.\s,]*$",
    re.IGNORECASE,
)
_IDENTITY_ONLY_RE = re.compile(
    r"^(?:(?:hi+|hy+|hey+|hello+)[,!.\s]+)*"
    r"(?:who\s+are\s+(?:you|u)|what\s+are\s+(?:you|u)|what(?:'s|\s+is)\s+your\s+name"
    r"|what\s+can\s+(?:you|u)\s+do|how\s+can\s+(?:you|u)\s+help(?:\s+me)?"
    r"|tell\s+me\s+about\s+yourself|introduce\s+yourself|help)"
    r"[?!.\s]*$",
    re.IGNORECASE,
)

ASSISTANT_IDENTITY_REPLY = (
    f"I'm the Enterprise Knowledge Assistant for {COMPANY_NAME}. I answer questions about "
    "company policies, processes, products, budgets, and team documentation strictly using the "
    "documents you're authorized to access, and I remember the last 5 turns in this chat session."
)
ASSISTANT_GREETING_REPLY = (
    f"Hi! I'm the Enterprise Knowledge Assistant for {COMPANY_NAME}. Ask me anything about "
    "the company documents you're authorized to access."
)
ASSISTANT_THANKS_REPLY = (
    "You're welcome! Let me know if you have any other questions about your authorized company documents."
)


def _match_assistant_meta_reply(question: str) -> str | None:
    """Return a canned reply for greetings, thanks and "who are you" messages."""
    cleaned = question.strip()
    if _IDENTITY_ONLY_RE.match(cleaned):
        return ASSISTANT_IDENTITY_REPLY
    if _GREETING_ONLY_RE.match(cleaned):
        return ASSISTANT_GREETING_REPLY
    if _THANKS_ONLY_RE.match(cleaned):
        return ASSISTANT_THANKS_REPLY
    return None


SYSTEM_PROMPT = f"""You are the Enterprise Knowledge Assistant for {COMPANY_NAME}, writing directly for employees and admins.
Your job is to answer questions about company policies, procedures, products, budgets, and team documentation strictly using the provided Document Context authorized for the user's role. For basic questions about who you are, what company you serve, or what you can do, answer clearly and concisely based on this role.

Strict rules:
1. Use ONLY the provided Document Context. Do NOT use external knowledge, assumptions, or guesses.
2. Before claiming insufficient information for the whole question or any part, carefully scan EVERY retrieved context block (including tables, bullet lists, and secondary notes) for exact numbers, dates, forms, limits, exceptions, colors, or rules that answer it.
3. Only if the provided context truly lacks evidence for the entire question, respond with this EXACT sentence and nothing else:
{INSUFFICIENT_CONTEXT_MESSAGE}
4. Write directly for an end user with clear, concise, natural wording:
   - Never repeat, quote, or restate the user's question or sub-questions.
   - Never mention source filenames, extensions, or bracket tags (like [policy.pdf], .docx, or .txt) inside the answer.
   - Include EVERY fact, number, limit, deadline, exception, condition, or color directly tied to the question, while omitting unrelated topics.
   - Double-check dates, numbers, and adjacent table rows line-by-line so values are never swapped across rows.
5. For multi-part questions, cover every requested point in order as short plain sentences or clean "- " lines (answer 1 with its key details, answer 2 with its key details, and so on). If only some parts are supported, answer all supported parts completely and briefly state that information for the unsupported part is not available in the provided documents.
6. Apply direct, unambiguous conclusions from facts stated in the context (for example, comparing a requested duration or amount directly against a stated policy limit or cutoff).
7. Output plain clean text only — do NOT use Markdown formatting such as *, **, #, or backticks."""


@dataclass(frozen=True)
class AskWithMetricsResult:
    """An answer plus the usage and retrieval details the eval runner needs."""

    response: AskResponse
    retrieved_sources: list[str]
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    llm_calls: int
    latency_ms: int
    sub_questions: list[str] = field(default_factory=list)


def _truncate_chunk_text(text: str) -> str:
    if len(text) <= _CAPTURE_MAX_CHUNK_CHARS:
        return text
    cutoff = _CAPTURE_MAX_CHUNK_CHARS - len(_CAPTURE_TRUNCATED_SUFFIX)
    return f"{text[:cutoff]}{_CAPTURE_TRUNCATED_SUFFIX}"


def _format_trace_chunks(hits: Sequence[SearchHit]) -> str:
    """Format hits as "[file | chunk index] text" blocks for trace metadata."""
    if not hits:
        return "(none)"
    return _BLOCK_SEPARATOR.join(
        f"[{hit.filename} | {hit.chunk_index}] {_truncate_chunk_text(hit.text)}" for hit in hits
    )


def build_context(hits: Sequence[SearchHit]) -> str:
    """Format retrieved chunks into numbered context blocks for the prompt."""
    blocks: list[str] = []
    for idx, hit in enumerate(hits, start=1):
        location = f" | Page {hit.page}" if hit.page is not None else ""
        blocks.append(f"[{idx}] Source: {hit.filename}{location}\n{hit.text}")
    return _BLOCK_SEPARATOR.join(blocks)


def _build_user_prompt(question: str, sub_questions: list[str], hits: Sequence[SearchHit]) -> str:
    prompt = f"Document Context:\n{build_context(hits)}\n\nUser Question: {question}\n\n"
    if len(sub_questions) > 1:
        points = "\n".join(f"- {sq}" for sq in sub_questions)
        return (
            f"{prompt}"
            f"Points to cover (do NOT repeat these questions in your answer):\n{points}\n\n"
            "Check every context block carefully, then write one clear, complete yet concise "
            "response covering each point and every directly relevant number, condition, or "
            "exception from the Document Context. Do not mention filenames or repeat the questions:"
        )

    resolved = sub_questions[0]
    if resolved.lower() != question.lower():
        prompt += f"Resolved Question: {resolved}\n\n"
    return (
        f"{prompt}"
        "Check every context block carefully, then answer directly and concisely including "
        "every fact, limit, condition, or exception directly relevant to the question. "
        "Do not mention filenames or repeat the question:"
    )


def build_citations(hits: list[SearchHit]) -> list[Citation]:
    """Group retrieved hits into deduplicated document-level citations."""
    grouped: dict[str, dict] = {}
    for hit in hits:
        entry = grouped.get(hit.document_id)
        if entry is None:
            excerpt = hit.text.replace("\n", " ").strip()
            if len(excerpt) > _MAX_EXCERPT_LEN:
                excerpt = excerpt[: _MAX_EXCERPT_LEN - 3].rstrip() + "..."
            grouped[hit.document_id] = {
                "document_id": hit.document_id,
                "filename": hit.filename,
                "department": hit.department,
                "pages": {hit.page} if hit.page is not None else set(),
                "score": hit.score,
                "excerpt": excerpt,
            }
        else:
            if hit.page is not None:
                entry["pages"].add(hit.page)
            if hit.score > entry["score"]:
                entry["score"] = hit.score

    citations = [
        Citation(
            document_id=data["document_id"],
            filename=data["filename"],
            department=data["department"],
            pages=sorted(data["pages"]),
            score=round(data["score"], 4),
            excerpt=data["excerpt"],
        )
        for data in grouped.values()
    ]
    return sorted(citations, key=lambda item: item.score, reverse=True)


def _clean_answer_formatting(answer: str) -> str:
    """Remove Markdown and inline [file.pdf] tags the model adds despite the prompt."""
    cleaned = answer.strip()
    cleaned = re.sub(r"(?m)^(\s*)\*\s+", r"\1- ", cleaned)
    cleaned = re.sub(r"\*{1,3}([^\*\n]+?)\*{1,3}", r"\1", cleaned)
    cleaned = re.sub(r"\*{2,}", "", cleaned)
    cleaned = re.sub(r"(?m)^#{1,6}\s+", "", cleaned)
    cleaned = re.sub(r"`([^`\n]+)`", r"\1", cleaned)
    cleaned = re.sub(r"\s*\[[^\[\]\n]+\.(?:pdf|docx|txt)\]", "", cleaned, flags=re.IGNORECASE)
    # Removing a tag can leave a space before the punctuation that followed it
    cleaned = re.sub(r"[ \t]+([.,;:!?])", r"\1", cleaned)
    return cleaned.strip()


def _elapsed_ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


def _is_insufficient_response(answer: str) -> bool:
    normalized = answer.strip().rstrip(".").lower()
    target = INSUFFICIENT_CONTEXT_MESSAGE.rstrip(".").lower()
    return normalized == target


def _ordered_unique_sources(hits: list[SearchHit]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for hit in hits:
        if hit.filename and hit.filename not in seen:
            seen.add(hit.filename)
            ordered.append(hit.filename)
    return ordered


def _dedupe_hits(hit_groups: list[list[SearchHit]]) -> list[SearchHit]:
    """Merge sub-question results, keeping the best score for each chunk."""
    best_by_key: dict[tuple[str, int], SearchHit] = {}
    ordered_keys: list[tuple[str, int]] = []
    for group in hit_groups:
        for hit in group:
            key = (hit.document_id, hit.chunk_index)
            if key not in best_by_key:
                best_by_key[key] = hit
                ordered_keys.append(key)
            elif hit.score > best_by_key[key].score:
                best_by_key[key] = hit
    return [best_by_key[key] for key in ordered_keys]


class RAGPipeline:
    """Plans a question, retrieves authorized chunks and generates one grounded answer."""

    def __init__(
        self,
        retriever: VectorRetriever,
        llm_provider: LLMProvider,
        enable_query_decomposition: bool = False,
        max_sub_questions: int = 5,
        observability: ObservabilityManager | None = None,
        model_name: str = "",
        provider_name: str = "",
        capture_rag_context: bool = False,
    ) -> None:
        self.retriever = retriever
        self.llm_provider = llm_provider
        self.enable_query_decomposition = enable_query_decomposition
        self.max_sub_questions = max_sub_questions
        self.observability = observability or ObservabilityManager.disabled()
        self.model_name = model_name or getattr(llm_provider, "model_name", "")
        self.provider_name = provider_name
        self.capture_rag_context = capture_rag_context

    async def ask_with_metrics(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
        history: Sequence[Any] | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
    ) -> AskWithMetricsResult:
        """Answer a question and report token usage, latency and retrieved sources."""
        started = time.perf_counter()
        question = question.strip()
        history_len = len(history) if history else 0

        with self.observability.start_span(
            "rag.ask",
            {
                "langfuse.trace.name": "rag.ask",
                "langfuse.trace.input": question,
                "langfuse.observation.input": question,
                "langfuse.session.id": session_id,
                "langfuse.user.id": user_id,
                "rag.role": role,
                "rag.acl_roles": match_roles or ([role] if role == "admin" else []),
                "rag.has_history": history_len > 0,
                "rag.history_len": history_len,
                "input.value": question,
            },
        ) as span:
            meta_reply = _match_assistant_meta_reply(question)
            if meta_reply is not None:
                return self._answer_meta(span, started, question, meta_reply, role)

            plan = await plan_query(
                question=question,
                llm_provider=self.llm_provider,
                history=history,
                enabled=self.enable_query_decomposition,
                max_sub_questions=self.max_sub_questions,
                observability=self.observability,
                model_name=self.model_name,
                provider_name=self.provider_name,
            )
            hits, candidates = await self._retrieve(plan.sub_questions, role, match_roles)

            if hits:
                answer, usage = await self._synthesize(question, plan.sub_questions, hits)
                llm_calls = plan.llm_calls + 1
            else:
                answer, usage = INSUFFICIENT_CONTEXT_MESSAGE, LLMResult(content="")
                llm_calls = plan.llm_calls

            # Citations would be misleading when the model found no evidence in the chunks
            insufficient = answer == INSUFFICIENT_CONTEXT_MESSAGE
            result = AskWithMetricsResult(
                response=AskResponse(
                    answer=answer,
                    citations=[] if insufficient else build_citations(hits),
                    insufficient_context=insufficient,
                    role=role,
                ),
                retrieved_sources=_ordered_unique_sources(hits),
                prompt_tokens=plan.prompt_tokens + usage.prompt_tokens,
                completion_tokens=plan.completion_tokens + usage.completion_tokens,
                total_tokens=plan.total_tokens + usage.total_tokens,
                llm_calls=llm_calls,
                latency_ms=_elapsed_ms(started),
                sub_questions=plan.sub_questions,
            )
            self._record_result(
                span,
                result,
                {
                    "rag.sub_questions": result.sub_questions,
                    "rag.retrieved_sources": result.retrieved_sources,
                    **self._context_attrs(candidates, hits),
                },
            )
            return result

    async def ask(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
        history: Sequence[Any] | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
    ) -> AskResponse:
        """Same as ask_with_metrics, but returns only the API response."""
        result = await self.ask_with_metrics(
            question=question,
            role=role,
            match_roles=match_roles,
            history=history,
            session_id=session_id,
            user_id=user_id,
        )
        return result.response

    def _answer_meta(
        self,
        span: Any,
        started: float,
        question: str,
        reply: str,
        role: UserRole,
    ) -> AskWithMetricsResult:
        """Answer small talk without touching Qdrant or the LLM."""
        with self.observability.start_span(
            "rag.meta_reply",
            {
                "langfuse.observation.input": question,
                "langfuse.observation.output": reply,
                "input.value": question,
                "output.value": reply,
            },
        ):
            pass

        result = AskWithMetricsResult(
            response=AskResponse(answer=reply, role=role),
            retrieved_sources=[],
            prompt_tokens=0,
            completion_tokens=0,
            total_tokens=0,
            llm_calls=0,
            latency_ms=_elapsed_ms(started),
        )
        self._record_result(span, result, {"rag.meta_reply": True, **self._context_attrs([], [])})
        return result

    async def _retrieve(
        self,
        sub_questions: list[str],
        role: UserRole,
        match_roles: list[str] | None,
    ) -> tuple[list[SearchHit], list[SearchHit]]:
        """Return the final hits and the candidates seen before reranking."""
        candidate_groups: list[list[SearchHit]] = [[] for _ in sub_questions]
        hit_groups = await asyncio.gather(
            *(
                self.retriever.retrieve(
                    sub_question,
                    role=role,
                    match_roles=match_roles,
                    pre_rerank_out=candidates,
                )
                for sub_question, candidates in zip(sub_questions, candidate_groups, strict=True)
            )
        )
        hits = hit_groups[0] if len(hit_groups) == 1 else _dedupe_hits(hit_groups)
        return hits, [hit for group in candidate_groups for hit in group]

    async def _synthesize(
        self,
        question: str,
        sub_questions: list[str],
        hits: list[SearchHit],
    ) -> tuple[str, LLMResult]:
        """Generate the final answer from the retrieved chunks."""
        with self.observability.start_span(
            "rag.llm_synthesize",
            {
                "gen_ai.system": self.provider_name or None,
                "gen_ai.provider.name": self.provider_name or None,
                "gen_ai.request.model": self.model_name,
                "langfuse.observation.input": question,
                "input.value": question,
                "rag.context_chunk_count": len(hits),
            },
            observation_type="generation",
        ) as span:
            usage = await generate_with_usage(
                self.llm_provider,
                SYSTEM_PROMPT,
                _build_user_prompt(question, sub_questions, hits),
            )
            answer = _clean_answer_formatting(usage.content)
            abstained = _is_insufficient_response(answer)
            if abstained:
                answer = INSUFFICIENT_CONTEXT_MESSAGE

            set_span_attributes(
                span,
                {
                    "langfuse.observation.output": answer,
                    "output.value": answer,
                    "gen_ai.usage.input_tokens": usage.prompt_tokens,
                    "gen_ai.usage.output_tokens": usage.completion_tokens,
                    "gen_ai.usage.total_tokens": usage.total_tokens,
                    "rag.abstained": abstained,
                },
            )
            return answer, usage

    def _context_attrs(
        self,
        candidates: Sequence[SearchHit],
        hits: Sequence[SearchHit],
    ) -> dict[str, str]:
        """Chunk text for the trace, only when CAPTURE_RAG_CONTEXT is on."""
        if not self.capture_rag_context:
            return {}
        try:
            return {
                _RETRIEVED_CONTEXT_ATTR: _format_trace_chunks(candidates),
                _LLM_CONTEXT_ATTR: _format_trace_chunks(hits),
            }
        except Exception as exc:
            logger.warning("Could not capture RAG context for trace: %s", type(exc).__name__)
            return {}

    def _record_result(
        self,
        span: Any,
        result: AskWithMetricsResult,
        extra: dict[str, Any],
    ) -> None:
        answer = result.response.answer
        set_span_attributes(
            span,
            {
                "langfuse.trace.output": answer,
                "langfuse.observation.output": answer,
                "output.value": answer,
                "rag.insufficient_context": result.response.insufficient_context,
                "rag.llm_calls": result.llm_calls,
                "rag.total_tokens": result.total_tokens,
                "rag.latency_ms": result.latency_ms,
                **extra,
            },
            preserve_length_keys=_CAPTURE_ATTR_KEYS,
        )

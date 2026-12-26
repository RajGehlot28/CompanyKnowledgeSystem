"""Stateless, document-grounded RAG pipeline with V3 compound query decomposition."""

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass, field
import inspect
import re
import time
from typing import Any

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.llm_service import LLMProvider, LLMResult
from app.observability import ObservabilityManager, set_span_attributes
from app.qdrant_store import SearchHit
from app.query_planner import plan_query
from app.retriever import VectorRetriever
from app.schemas import AskResponse, Citation, UserRole

COMPANY_NAME = "Acme Cloud Technologies"
_MAX_EXCERPT_LEN = 220
_CAPTURE_MAX_CHUNK_CHARS = 2000
_CAPTURE_TRUNCATED_SUFFIX = "[truncated]"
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
    """Return a safe built-in reply only for pure greetings/identity/thanks messages."""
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
    """RAG response bundled with token usage, latency, sub-questions, and retrieved filenames."""

    response: AskResponse
    retrieved_sources: list[str]
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    llm_calls: int
    latency_ms: int
    sub_questions: list[str] = field(default_factory=list)


def _truncate_chunk_text(text: str, max_chars: int = _CAPTURE_MAX_CHUNK_CHARS) -> str:
    """Apply a consistent per-chunk length cap with an explicit truncation marker."""
    if len(text) <= max_chars:
        return text
    cutoff = max(0, max_chars - len(_CAPTURE_TRUNCATED_SUFFIX))
    return f"{text[:cutoff]}{_CAPTURE_TRUNCATED_SUFFIX}"


def _format_trace_chunks(
    hits: Sequence[SearchHit],
    max_chunk_chars: int = _CAPTURE_MAX_CHUNK_CHARS,
) -> str:
    """Format hits as `[source file | chunk id] full chunk text` for trace metadata."""
    if not hits:
        return "(none)"
    blocks: list[str] = []
    for hit in hits:
        snippet = _truncate_chunk_text(hit.text, max_chars=max_chunk_chars)
        blocks.append(f"[{hit.filename} | {hit.chunk_index}] {snippet}")
    return "\n\n---\n\n".join(blocks)


def _build_context_and_trace(
    hits: list[SearchHit],
    *,
    capture_trace: bool = False,
    max_chunk_chars: int = _CAPTURE_MAX_CHUNK_CHARS,
) -> tuple[str, str | None]:
    """Build the LLM prompt context string and, when enabled, matching trace metadata."""
    prompt_blocks: list[str] = []
    trace_blocks: list[str] | None = [] if capture_trace else None
    for idx, hit in enumerate(hits, start=1):
        location = f" | Page {hit.page}" if hit.page is not None else ""
        prompt_blocks.append(f"[{idx}] Source: {hit.filename}{location}\n{hit.text}")
        if trace_blocks is not None:
            try:
                snippet = _truncate_chunk_text(hit.text, max_chars=max_chunk_chars)
                trace_blocks.append(f"[{hit.filename} | {hit.chunk_index}] {snippet}")
            except Exception:
                trace_blocks = None
    prompt_context = "\n\n---\n\n".join(prompt_blocks)
    trace_context: str | None = None
    if trace_blocks is not None:
        try:
            trace_context = "\n\n---\n\n".join(trace_blocks) if trace_blocks else "(none)"
        except Exception:
            trace_context = None
    return prompt_context, trace_context


def build_context(hits: list[SearchHit]) -> str:
    """Format retrieved chunks into labelled context blocks for the prompt."""
    prompt_context, _ = _build_context_and_trace(hits, capture_trace=False)
    return prompt_context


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
    """Strip Markdown markers and accidental inline [filename.ext] citations for clean end-user text."""
    cleaned = answer.strip()
    cleaned = re.sub(r"(?m)^(\s*)\*\s+", r"\1- ", cleaned)
    cleaned = re.sub(r"\*{1,3}([^\*\n]+?)\*{1,3}", r"\1", cleaned)
    cleaned = re.sub(r"\*{2,}", "", cleaned)
    cleaned = re.sub(r"(?m)^#{1,6}\s+", "", cleaned)
    cleaned = re.sub(r"`([^`\n]+)`", r"\1", cleaned)
    # Strip accidental inline [filename.pdf/.docx/.txt] tags (citations are returned separately)
    cleaned = re.sub(r"\s*\[[^\[\]\n]+\.(?:pdf|docx|txt)\]", "", cleaned, flags=re.IGNORECASE)
    # Clean stray double spaces before punctuation left by tag removal
    cleaned = re.sub(r"[ \t]+([.,;:!?])", r"\1", cleaned)
    return cleaned.strip()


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
    """Merge parallel sub-query results cleanly, keeping highest score per chunk."""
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
    """Coordinates planning, parallel ACL-filtered retrieval, single synthesis, and citations."""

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
        self.provider_name = provider_name or ""
        self.capture_rag_context = capture_rag_context

    def _build_capture_attrs(
        self,
        *,
        retrieved_hits: Sequence[SearchHit] = (),
        llm_context: str | None = None,
    ) -> dict[str, str]:
        """Safely format retrieval/LLM context attributes without affecting responses."""
        if not self.capture_rag_context:
            return {}
        try:
            return {
                _RETRIEVED_CONTEXT_ATTR: _format_trace_chunks(retrieved_hits),
                _LLM_CONTEXT_ATTR: llm_context if llm_context is not None else "(none)",
            }
        except Exception:
            return {}

    async def ask_with_metrics(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
        history: Sequence[Any] | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
    ) -> AskWithMetricsResult:
        """Process one question (with optional short-term session history) and emit OTel spans."""
        started = time.perf_counter()
        cleaned_question = question.strip()
        history_len = len(history) if history else 0

        with self.observability.start_span(
            "rag.ask",
            {
                "langfuse.trace.name": "rag.ask",
                "langfuse.trace.input": cleaned_question,
                "langfuse.observation.input": cleaned_question,
                "langfuse.session.id": session_id,
                "langfuse.user.id": user_id,
                "rag.role": role,
                "rag.acl_roles": match_roles or ([role] if role == "admin" else []),
                "rag.has_history": history_len > 0,
                "rag.history_len": history_len,
                "input.value": cleaned_question,
            },
            observation_type="span",
        ) as root_span:
            # step-0: handle pure greetings/identity questions cleanly without hitting Qdrant or LLM
            meta_reply = _match_assistant_meta_reply(cleaned_question)
            if meta_reply is not None:
                with self.observability.start_span(
                    "rag.meta_reply",
                    {
                        "langfuse.observation.input": cleaned_question,
                        "langfuse.observation.output": meta_reply,
                        "input.value": cleaned_question,
                        "output.value": meta_reply,
                    },
                ):
                    pass
                elapsed = int((time.perf_counter() - started) * 1000)
                set_span_attributes(
                    root_span,
                    {
                        "langfuse.trace.output": meta_reply,
                        "langfuse.observation.output": meta_reply,
                        "output.value": meta_reply,
                        "rag.insufficient_context": False,
                        "rag.llm_calls": 0,
                        "rag.total_tokens": 0,
                        "rag.latency_ms": elapsed,
                        "rag.meta_reply": True,
                        **self._build_capture_attrs(),
                    },
                    preserve_length_keys=_CAPTURE_ATTR_KEYS,
                )
                return AskWithMetricsResult(
                    response=AskResponse(
                        answer=meta_reply,
                        citations=[],
                        insufficient_context=False,
                        role=role,
                    ),
                    retrieved_sources=[],
                    prompt_tokens=0,
                    completion_tokens=0,
                    total_tokens=0,
                    llm_calls=0,
                    latency_ms=elapsed,
                    sub_questions=[],
                )

            # step-1: merged follow-up rewrite + compound split (0 extra LLM calls on Turn-1 single questions)
            plan = await plan_query(
                question=cleaned_question,
                llm_provider=self.llm_provider,
                history=history,
                enabled=self.enable_query_decomposition,
                max_sub_questions=self.max_sub_questions,
                observability=self.observability,
                model_name=self.model_name,
                provider_name=self.provider_name,
            )
            sub_questions = plan.sub_questions

            # step-2: retrieve in parallel per sub-question (still strictly ACL pre-filtered)
            pre_rerank_hits: list[SearchHit] = []
            supports_pre_rerank = (
                self.capture_rag_context
                and "pre_rerank_out" in inspect.signature(self.retriever.retrieve).parameters
            )
            if len(sub_questions) == 1:
                if supports_pre_rerank:
                    hits = await self.retriever.retrieve(
                        sub_questions[0],
                        role=role,
                        match_roles=match_roles,
                        pre_rerank_out=pre_rerank_hits,
                    )
                else:
                    hits = await self.retriever.retrieve(
                        sub_questions[0],
                        role=role,
                        match_roles=match_roles,
                    )
            else:
                if supports_pre_rerank:
                    per_call_pre: list[list[SearchHit]] = [[] for _ in sub_questions]
                    hit_groups = await asyncio.gather(
                        *(
                            self.retriever.retrieve(
                                sq,
                                role=role,
                                match_roles=match_roles,
                                pre_rerank_out=buf,
                            )
                            for sq, buf in zip(sub_questions, per_call_pre, strict=True)
                        )
                    )
                    pre_rerank_hits = [chunk for buf in per_call_pre for chunk in buf]
                else:
                    hit_groups = await asyncio.gather(
                        *(
                            self.retriever.retrieve(sq, role=role, match_roles=match_roles)
                            for sq in sub_questions
                        )
                    )
                hits = _dedupe_hits(list(hit_groups))

            retrieved_sources = _ordered_unique_sources(hits)
            if not hits:
                elapsed = int((time.perf_counter() - started) * 1000)
                set_span_attributes(
                    root_span,
                    {
                        "langfuse.trace.output": INSUFFICIENT_CONTEXT_MESSAGE,
                        "langfuse.observation.output": INSUFFICIENT_CONTEXT_MESSAGE,
                        "output.value": INSUFFICIENT_CONTEXT_MESSAGE,
                        "rag.insufficient_context": True,
                        "rag.sub_questions": sub_questions,
                        "rag.retrieved_sources": [],
                        "rag.llm_calls": plan.llm_calls,
                        "rag.total_tokens": plan.total_tokens,
                        "rag.latency_ms": elapsed,
                        **self._build_capture_attrs(retrieved_hits=pre_rerank_hits),
                    },
                    preserve_length_keys=_CAPTURE_ATTR_KEYS,
                )
                return AskWithMetricsResult(
                    response=AskResponse(
                        answer=INSUFFICIENT_CONTEXT_MESSAGE,
                        citations=[],
                        insufficient_context=True,
                        role=role,
                    ),
                    retrieved_sources=[],
                    prompt_tokens=plan.prompt_tokens,
                    completion_tokens=plan.completion_tokens,
                    total_tokens=plan.total_tokens,
                    llm_calls=plan.llm_calls,
                    latency_ms=elapsed,
                    sub_questions=sub_questions,
                )

            # step-3: build one grounded synthesis prompt from deduplicated context
            context_text, llm_trace_context = _build_context_and_trace(
                hits,
                capture_trace=self.capture_rag_context,
            )
            if len(sub_questions) > 1:
                bullet_parts = "\n".join(f"- {sq}" for sq in sub_questions)
                user_prompt = (
                    f"Document Context:\n{context_text}\n\n"
                    f"User Question: {cleaned_question}\n\n"
                    f"Points to cover (do NOT repeat these questions in your answer):\n{bullet_parts}\n\n"
                    "Check every context block carefully, then write one clear, complete yet concise "
                    "response covering each point and every directly relevant number, condition, or "
                    "exception from the Document Context. Do not mention filenames or repeat the questions:"
                )
            else:
                effective_question = sub_questions[0]
                resolved_line = (
                    f"Resolved Question: {effective_question}\n\n"
                    if effective_question.lower() != cleaned_question.lower()
                    else ""
                )
                user_prompt = (
                    f"Document Context:\n{context_text}\n\n"
                    f"User Question: {cleaned_question}\n\n"
                    f"{resolved_line}"
                    "Check every context block carefully, then answer directly and concisely including "
                    "every fact, limit, condition, or exception directly relevant to the question. "
                    "Do not mention filenames or repeat the question:"
                )

            # step-4: synthesize once and sum planner + synthesis tokens honestly
            with self.observability.start_span(
                "rag.llm_synthesize",
                {
                    "gen_ai.system": self.provider_name or None,
                    "gen_ai.provider.name": self.provider_name or None,
                    "gen_ai.request.model": self.model_name,
                    "langfuse.observation.input": cleaned_question,
                    "input.value": cleaned_question,
                    "rag.context_chunk_count": len(hits),
                },
                observation_type="generation",
            ) as gen_span:
                generate_with_usage = getattr(self.llm_provider, "generate_with_usage", None)
                if callable(generate_with_usage):
                    llm_result: LLMResult = await generate_with_usage(
                        system_prompt=SYSTEM_PROMPT,
                        user_prompt=user_prompt,
                    )
                    answer = llm_result.content
                    synth_prompt_tok = llm_result.prompt_tokens
                    synth_comp_tok = llm_result.completion_tokens
                    synth_total_tok = llm_result.total_tokens
                else:
                    answer = await self.llm_provider.generate(
                        system_prompt=SYSTEM_PROMPT,
                        user_prompt=user_prompt,
                    )
                    synth_prompt_tok = 0
                    synth_comp_tok = 0
                    synth_total_tok = 0

                answer = _clean_answer_formatting(answer)
                abstained = _is_insufficient_response(answer)
                final_answer = INSUFFICIENT_CONTEXT_MESSAGE if abstained else answer
                set_span_attributes(
                    gen_span,
                    {
                        "langfuse.observation.output": final_answer,
                        "output.value": final_answer,
                        "gen_ai.usage.input_tokens": synth_prompt_tok,
                        "gen_ai.usage.output_tokens": synth_comp_tok,
                        "gen_ai.usage.total_tokens": synth_total_tok,
                        "rag.abstained": abstained,
                    },
                )

            prompt_tokens = plan.prompt_tokens + synth_prompt_tok
            completion_tokens = plan.completion_tokens + synth_comp_tok
            total_tokens = plan.total_tokens + synth_total_tok
            elapsed = int((time.perf_counter() - started) * 1000)
            total_calls = plan.llm_calls + 1

            # step-5: withhold citations if the LLM determined evidence is insufficient
            set_span_attributes(
                root_span,
                {
                    "langfuse.trace.output": final_answer,
                    "langfuse.observation.output": final_answer,
                    "output.value": final_answer,
                    "rag.insufficient_context": abstained,
                    "rag.sub_questions": sub_questions,
                    "rag.retrieved_sources": retrieved_sources,
                    "rag.llm_calls": total_calls,
                    "rag.total_tokens": total_tokens,
                    "rag.latency_ms": elapsed,
                    **self._build_capture_attrs(
                        retrieved_hits=pre_rerank_hits,
                        llm_context=llm_trace_context,
                    ),
                },
                preserve_length_keys=_CAPTURE_ATTR_KEYS,
            )
            if abstained:
                return AskWithMetricsResult(
                    response=AskResponse(
                        answer=INSUFFICIENT_CONTEXT_MESSAGE,
                        citations=[],
                        insufficient_context=True,
                        role=role,
                    ),
                    retrieved_sources=retrieved_sources,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    total_tokens=total_tokens,
                    llm_calls=total_calls,
                    latency_ms=elapsed,
                    sub_questions=sub_questions,
                )

            citations = build_citations(hits)
            return AskWithMetricsResult(
                response=AskResponse(
                    answer=answer,
                    citations=citations,
                    insufficient_context=False,
                    role=role,
                ),
                retrieved_sources=retrieved_sources,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                total_tokens=total_tokens,
                llm_calls=total_calls,
                latency_ms=elapsed,
                sub_questions=sub_questions,
            )

    async def ask(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
        history: Sequence[Any] | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
    ) -> AskResponse:
        """Process a question strictly using authorized documents (with optional short-term history)."""
        result = await self.ask_with_metrics(
            question=question,
            role=role,
            match_roles=match_roles,
            history=history,
            session_id=session_id,
            user_id=user_id,
        )
        return result.response

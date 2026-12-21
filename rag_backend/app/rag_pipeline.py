"""Stateless, document-grounded RAG pipeline orchestration with optional usage metrics."""

from dataclasses import dataclass
import re
import time

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.llm_service import LLMProvider, LLMResult
from app.qdrant_store import SearchHit
from app.retriever import VectorRetriever
from app.schemas import AskResponse, Citation, UserRole

_MAX_EXCERPT_LEN = 220

SYSTEM_PROMPT = f"""You are a document-grounded Enterprise Knowledge Assistant.

Strict rules:
1. Answer the user's question using ONLY the provided document context.
2. Do NOT use external knowledge, assumptions, or guesses.
3. If the provided context does not contain sufficient information to answer the question, respond with this EXACT sentence and nothing else:
{INSUFFICIENT_CONTEXT_MESSAGE}
4. Include the source document filename(s) in your answer in brackets, for example: [policy.pdf].
5. Keep the answer concise, accurate, and directly relevant to the question.
6. Never present assumptions or inferred facts as certain.
7. Output plain clean text only — do NOT use Markdown formatting such as *, **, #, or backticks. For lists, use "- " dashes or numbered lines like "1. "."""


@dataclass(frozen=True)
class AskWithMetricsResult:
    """RAG response bundled with token usage, latency, and raw retrieved filenames."""

    response: AskResponse
    retrieved_sources: list[str]
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    llm_calls: int
    latency_ms: int


def build_context(hits: list[SearchHit]) -> str:
    """Format retrieved chunks into labelled context blocks for the prompt."""
    blocks: list[str] = []
    for idx, hit in enumerate(hits, start=1):
        location = f" | Page {hit.page}" if hit.page is not None else ""
        blocks.append(f"[{idx}] Source: {hit.filename}{location}\n{hit.text}")
    return "\n\n---\n\n".join(blocks)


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
    """Strip Markdown asterisks, heading hashes, and backticks for clean plain-text output."""
    cleaned = answer.strip()
    # Turn leading "* " Markdown bullets into plain "- " bullets
    cleaned = re.sub(r"(?m)^(\s*)\*\s+", r"\1- ", cleaned)
    # Strip paired Markdown bold/italic markers (***text***, **text**, *text*)
    cleaned = re.sub(r"\*{1,3}([^\*\n]+?)\*{1,3}", r"\1", cleaned)
    # Remove any leftover stray double/triple asterisks
    cleaned = re.sub(r"\*{2,}", "", cleaned)
    # Remove leading Markdown heading hashes and inline backticks
    cleaned = re.sub(r"(?m)^#{1,6}\s+", "", cleaned)
    cleaned = re.sub(r"`([^`\n]+)`", r"\1", cleaned)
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


class RAGPipeline:
    """Coordinates retrieval, prompt building, generation, citations, and usage tracking."""

    def __init__(self, retriever: VectorRetriever, llm_provider: LLMProvider) -> None:
        self.retriever = retriever
        self.llm_provider = llm_provider

    async def ask_with_metrics(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
    ) -> AskWithMetricsResult:
        """Process one independent question and return answer plus token/latency metrics."""
        started = time.perf_counter()
        cleaned_question = question.strip()

        # step-1: retrieve top-K chunks accessible to the caller's verified ACL tags
        hits = await self.retriever.retrieve(
            cleaned_question,
            role=role,
            match_roles=match_roles,
        )
        retrieved_sources = _ordered_unique_sources(hits)
        if not hits:
            elapsed = int((time.perf_counter() - started) * 1000)
            return AskWithMetricsResult(
                response=AskResponse(
                    answer=INSUFFICIENT_CONTEXT_MESSAGE,
                    citations=[],
                    insufficient_context=True,
                    role=role,
                ),
                retrieved_sources=[],
                prompt_tokens=0,
                completion_tokens=0,
                total_tokens=0,
                llm_calls=0,
                latency_ms=elapsed,
            )

        # step-2: build grounded prompt strictly from retrieved context (no memory/history)
        context_text = build_context(hits)
        user_prompt = (
            f"Document Context:\n{context_text}\n\n"
            f"Question: {cleaned_question}\n\n"
            "Answer strictly using the Document Context above:"
        )

        # step-3: generate answer and capture token usage when supported by the provider
        generate_with_usage = getattr(self.llm_provider, "generate_with_usage", None)
        if callable(generate_with_usage):
            llm_result: LLMResult = await generate_with_usage(
                system_prompt=SYSTEM_PROMPT,
                user_prompt=user_prompt,
            )
            answer = llm_result.content
            prompt_tokens = llm_result.prompt_tokens
            completion_tokens = llm_result.completion_tokens
            total_tokens = llm_result.total_tokens
        else:
            answer = await self.llm_provider.generate(
                system_prompt=SYSTEM_PROMPT,
                user_prompt=user_prompt,
            )
            prompt_tokens = 0
            completion_tokens = 0
            total_tokens = 0

        elapsed = int((time.perf_counter() - started) * 1000)
        answer = _clean_answer_formatting(answer)

        # step-4: withhold citations if the LLM determined evidence is insufficient
        if _is_insufficient_response(answer):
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
                llm_calls=1,
                latency_ms=elapsed,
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
            llm_calls=1,
            latency_ms=elapsed,
        )

    async def ask(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
    ) -> AskResponse:
        """Process a single independent question strictly using authorized documents."""
        result = await self.ask_with_metrics(question=question, role=role, match_roles=match_roles)
        return result.response

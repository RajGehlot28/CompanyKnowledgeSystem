"""Stateless, document-grounded RAG pipeline orchestration (V1)."""

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.llm_service import LLMProvider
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
6. Never present assumptions or inferred facts as certain."""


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


def _is_insufficient_response(answer: str) -> bool:
    normalized = answer.strip().rstrip(".").lower()
    target = INSUFFICIENT_CONTEXT_MESSAGE.rstrip(".").lower()
    return normalized == target


class RAGPipeline:
    """Coordinates retrieval, prompt building, generation, and citations."""

    def __init__(self, retriever: VectorRetriever, llm_provider: LLMProvider) -> None:
        self.retriever = retriever
        self.llm_provider = llm_provider

    async def ask(
        self,
        question: str,
        role: UserRole,
        match_roles: list[str] | None = None,
    ) -> AskResponse:
        """Process a single independent question strictly using authorized documents."""
        cleaned_question = question.strip()

        # step-1: retrieve top-K chunks accessible to the caller's verified ACL tags
        hits = await self.retriever.retrieve(
            cleaned_question,
            role=role,
            match_roles=match_roles,
        )
        if not hits:
            return AskResponse(
                answer=INSUFFICIENT_CONTEXT_MESSAGE,
                citations=[],
                insufficient_context=True,
                role=role,
            )

        # step-2: build grounded prompt strictly from retrieved context (no memory/history)
        context_text = build_context(hits)
        user_prompt = (
            f"Document Context:\n{context_text}\n\n"
            f"Question: {cleaned_question}\n\n"
            "Answer strictly using the Document Context above:"
        )

        # step-3: generate answer via configured LLM provider
        answer = await self.llm_provider.generate(
            system_prompt=SYSTEM_PROMPT,
            user_prompt=user_prompt,
        )

        # step-4: withhold citations if the LLM determined evidence is insufficient
        if _is_insufficient_response(answer):
            return AskResponse(
                answer=INSUFFICIENT_CONTEXT_MESSAGE,
                citations=[],
                insufficient_context=True,
                role=role,
            )

        citations = build_citations(hits)
        return AskResponse(
            answer=answer,
            citations=citations,
            insufficient_context=False,
            role=role,
        )

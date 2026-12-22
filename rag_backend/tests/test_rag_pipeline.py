"""Tests for RAG answer generation, citations, insufficient-context, and statelessness."""

import asyncio

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.ingestion_service import IngestionService
from app.qdrant_store import SearchHit
from app.rag_pipeline import RAGPipeline, _clean_answer_formatting, build_citations
from app.retriever import VectorRetriever
from tests.conftest import RecordingLLMProvider, make_memory_store


def test_build_citations_deduplicates_and_sorts_pages():
    hits = [
        SearchHit(text="chunk a", document_id="doc-1", filename="handbook.pdf", department="hr", page=4, chunk_index=2, score=0.72),
        SearchHit(text="chunk b", document_id="doc-1", filename="handbook.pdf", department="hr", page=2, chunk_index=0, score=0.88),
        SearchHit(text="chunk c", document_id="doc-2", filename="faq.txt", department="sales", page=None, chunk_index=0, score=0.55),
    ]
    citations = build_citations(hits)
    assert len(citations) == 2
    assert citations[0].document_id == "doc-1"
    assert citations[0].department == "hr"
    assert citations[0].pages == [2, 4]
    assert citations[0].score == 0.88
    assert citations[1].document_id == "doc-2"


def test_pipeline_returns_grounded_answer_citations_and_is_stateless(
    test_settings, fake_embeddings
):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "policy.txt",
                b"Remote work policy allows two days per week from home.",
                department="hr",
                allowed_roles=["admin", "all"],
            )

            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.3)
            llm = RecordingLLMProvider(
                reply="Employees may work remotely two days per week [policy.txt]."
            )
            pipeline = RAGPipeline(retriever=retriever, llm_provider=llm)

            first = await pipeline.ask(
                "What is the remote work policy?",
                role="user",
                match_roles=["all", "sales"],
            )
            assert first.insufficient_context is False
            # Inline filename tag is stripped from end-user answer; citations carry the filename
            assert "policy.txt" not in first.answer
            assert len(first.citations) == 1
            assert first.citations[0].filename == "policy.txt"

            second = await pipeline.ask(
                "How many remote work days?",
                role="user",
                match_roles=["all", "sales"],
            )
            assert second.insufficient_context is False
            assert len(llm.calls) == 2
            second_prompt = llm.calls[1][1]
            assert "What is the remote work policy?" not in second_prompt
            assert "Employees may work remotely two days per week" not in second_prompt
        finally:
            await store.close()

    asyncio.run(scenario())


def test_pipeline_insufficient_context_when_no_hits_or_llm_abstains(
    test_settings, fake_embeddings
):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "payroll.txt",
                b"Confidential executive payroll bonus details.",
                department="executive",
                allowed_roles=["admin"],
            )

            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.3)
            llm = RecordingLLMProvider(reply=INSUFFICIENT_CONTEXT_MESSAGE)
            pipeline = RAGPipeline(retriever=retriever, llm_provider=llm)

            no_hits_res = await pipeline.ask("executive payroll bonus", role="user", match_roles=["all", "hr"])
            assert no_hits_res.answer == INSUFFICIENT_CONTEXT_MESSAGE
            assert no_hits_res.insufficient_context is True
            assert no_hits_res.citations == []
            assert len(llm.calls) == 0

            abstain_res = await pipeline.ask("executive payroll bonus", role="admin", match_roles=["admin"])
            assert abstain_res.answer == INSUFFICIENT_CONTEXT_MESSAGE
            assert abstain_res.insufficient_context is True
            assert abstain_res.citations == []
            assert len(llm.calls) == 1
        finally:
            await store.close()

    asyncio.run(scenario())


def test_clean_answer_formatting_strips_markdown_asterisks():
    raw = (
        "Based on the provided document:\n\n"
        "* **Who to notify and when:** Notify before 10:00 AM [employee_handbook.pdf].\n"
        "* *Doctor's note:* Required after `3` consecutive sick days.\n"
        "### Extra\n"
        "Formula example: 2 * 3 = 6"
    )
    cleaned = _clean_answer_formatting(raw)
    assert "**" not in cleaned
    assert "\n* " not in cleaned
    assert not cleaned.startswith("* ")
    assert "`" not in cleaned
    assert "###" not in cleaned
    assert "- Who to notify and when: Notify before 10:00 AM." in cleaned
    assert "- Doctor's note: Required after 3 consecutive sick days." in cleaned
    assert "employee_handbook.pdf" not in cleaned
    assert "2 * 3 = 6" in cleaned

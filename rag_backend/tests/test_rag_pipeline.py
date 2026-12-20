"""Tests for RAG answer generation, citations, insufficient-context, and statelessness."""

import asyncio

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.ingestion_service import IngestionService
from app.qdrant_store import SearchHit
from app.rag_pipeline import RAGPipeline, build_citations
from app.retriever import VectorRetriever
from tests.conftest import RecordingLLMProvider, make_memory_store


def test_build_citations_deduplicates_and_sorts_pages():
    hits = [
        SearchHit(text="chunk a", document_id="doc-1", filename="handbook.pdf", page=4, chunk_index=2, score=0.72),
        SearchHit(text="chunk b", document_id="doc-1", filename="handbook.pdf", page=2, chunk_index=0, score=0.88),
        SearchHit(text="chunk c", document_id="doc-2", filename="faq.txt", page=None, chunk_index=0, score=0.55),
    ]
    citations = build_citations(hits)
    assert len(citations) == 2
    assert citations[0].document_id == "doc-1"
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
                access_level="all",
            )

            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.3)
            llm = RecordingLLMProvider(
                reply="Employees may work remotely two days per week [policy.txt]."
            )
            pipeline = RAGPipeline(retriever=retriever, llm_provider=llm)

            first = await pipeline.ask("What is the remote work policy?", role="user")
            assert first.insufficient_context is False
            assert "policy.txt" in first.answer
            assert len(first.citations) == 1
            assert first.citations[0].filename == "policy.txt"

            # Second question must not include the first question/answer in the LLM prompt
            second = await pipeline.ask("How many remote work days?", role="user")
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
                access_level="admin_only",
            )

            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.3)
            llm = RecordingLLMProvider(reply=INSUFFICIENT_CONTEXT_MESSAGE)
            pipeline = RAGPipeline(retriever=retriever, llm_provider=llm)

            # No accessible chunks for user -> exact fallback without calling LLM
            no_hits_res = await pipeline.ask("executive payroll bonus", role="user")
            assert no_hits_res.answer == INSUFFICIENT_CONTEXT_MESSAGE
            assert no_hits_res.insufficient_context is True
            assert no_hits_res.citations == []
            assert len(llm.calls) == 0

            # Accessible chunk exists for admin, LLM abstains -> exact fallback with no citations
            abstain_res = await pipeline.ask("executive payroll bonus", role="admin")
            assert abstain_res.answer == INSUFFICIENT_CONTEXT_MESSAGE
            assert abstain_res.insufficient_context is True
            assert abstain_res.citations == []
            assert len(llm.calls) == 1
        finally:
            await store.close()

    asyncio.run(scenario())

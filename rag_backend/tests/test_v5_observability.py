"""Unit tests for V5 OpenTelemetry -> Langfuse observability spans."""

import asyncio
from dataclasses import replace

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
import pytest

from app.config import load_settings
from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.observability import ObservabilityManager
from app.qdrant_store import SearchHit
from app.rag_pipeline import RAGPipeline, _CAPTURE_MAX_CHUNK_CHARS
from app.retriever import VectorRetriever
from tests.conftest import make_memory_store


class FakeUsageLLM:
    model_name = "gemini-3.5-flash-lite"

    def __init__(self, replies: list[tuple[str, int, int]]) -> None:
        self._replies = list(replies)

    async def generate_with_usage(self, system_prompt: str, user_prompt: str) -> LLMResult:
        del system_prompt, user_prompt
        content, p_tok, c_tok = self._replies.pop(0)
        return LLMResult(
            content=content,
            prompt_tokens=p_tok,
            completion_tokens=c_tok,
            total_tokens=p_tok + c_tok,
        )

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        return (await self.generate_with_usage(system_prompt, user_prompt)).content


def _make_memory_observability():
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return ObservabilityManager(tracer_provider=provider, enabled=True), exporter


def test_observability_disabled_is_safe_noop():
    obs = ObservabilityManager.disabled()
    assert obs.enabled is False
    with obs.start_span("rag.ask", {"key": "value"}) as span:
        span.set_attribute("extra", 123)
    assert obs.flush() is True
    obs.shutdown()


def test_pipeline_emits_nested_otel_spans_with_session_and_token_attributes(
    test_settings, fake_embeddings
):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "travel.txt",
                b"Domestic hotel cap is $220 per night and international hotel cap is $300 per night.",
                department="hr",
                allowed_roles=["admin", "all"],
            )

            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.25,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            llm = FakeUsageLLM([
                ('{"sub_questions": ["international hotel cap"]}', 55, 14),
                ("The international hotel cap is $300 per night.", 120, 18),
            ])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=True,
                max_sub_questions=5,
                observability=obs,
                model_name="gemini-3.5-flash-lite",
                provider_name="gemini",
            )

            res = await pipeline.ask_with_metrics(
                "What about international?",
                role="user",
                match_roles=["all", "hr"],
                history=[
                    {"role": "user", "content": "What is the domestic hotel cap?"},
                    {"role": "assistant", "content": "It is $220 per night."},
                ],
                session_id="conv-1234",
                user_id="7",
            )
            assert res.response.insufficient_context is False
        finally:
            await store.close()

    asyncio.run(scenario())
    spans = exporter.get_finished_spans()
    by_name = {s.name: s for s in spans}

    assert {"rag.ask", "rag.plan_query", "rag.retrieve", "rag.llm_synthesize"} <= set(by_name.keys())

    root = by_name["rag.ask"]
    assert root.attributes["langfuse.trace.input"] == "What about international?"
    assert root.attributes["langfuse.trace.output"] == "The international hotel cap is $300 per night."
    assert root.attributes["langfuse.observation.input"] == "What about international?"
    assert root.attributes["langfuse.observation.output"] == "The international hotel cap is $300 per night."
    assert root.attributes["langfuse.session.id"] == "conv-1234"
    assert root.attributes["langfuse.user.id"] == "7"
    assert root.attributes["rag.role"] == "user"
    assert root.attributes["rag.has_history"] is True
    assert root.attributes["rag.total_tokens"] == 207
    assert root.attributes["rag.llm_calls"] == 2
    assert root.attributes["rag.insufficient_context"] is False

    planner = by_name["rag.plan_query"]
    assert planner.attributes["langfuse.observation.type"] == "generation"
    assert planner.attributes["gen_ai.system"] == "gemini"
    assert planner.attributes["gen_ai.provider.name"] == "gemini"
    assert planner.attributes["gen_ai.usage.input_tokens"] == 55
    assert planner.attributes["planner.skipped"] is False

    retrieval = by_name["rag.retrieve"]
    assert retrieval.attributes["retrieval.mode"] == "hybrid_rrf"
    assert retrieval.attributes["retrieval.returned_chunks"] >= 1

    synth = by_name["rag.llm_synthesize"]
    assert synth.attributes["langfuse.observation.type"] == "generation"
    assert synth.attributes["langfuse.observation.input"] == "What about international?"
    assert synth.attributes["langfuse.observation.output"] == "The international hotel cap is $300 per night."
    assert synth.attributes["gen_ai.system"] == "gemini"
    assert synth.attributes["gen_ai.provider.name"] == "gemini"
    assert synth.attributes["gen_ai.request.model"] == "gemini-3.5-flash-lite"
    assert synth.attributes["gen_ai.usage.total_tokens"] == 138
    assert synth.attributes["rag.abstained"] is False


def test_meta_reply_records_zero_token_span(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            retriever = VectorRetriever(fake_embeddings, store, observability=obs)
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=FakeUsageLLM([]),
                observability=obs,
            )
            res = await pipeline.ask_with_metrics("hy, who are you?", role="admin", match_roles=["admin"])
            assert res.llm_calls == 0
        finally:
            await store.close()

    asyncio.run(scenario())
    names = {s.name for s in exporter.get_finished_spans()}
    assert "rag.ask" in names
    assert "rag.meta_reply" in names
    assert "rag.llm_synthesize" not in names
    root = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"][0]
    assert "langfuse.observation.metadata.retrieved_context" not in root.attributes
    assert "langfuse.observation.metadata.llm_context" not in root.attributes


class _KeepOnlyFilenameReranker:
    """Deterministic test reranker that drops candidates not matching target filename."""

    def __init__(self, keep_filename: str, top_k: int = 5) -> None:
        self.keep_filename = keep_filename
        self.top_k = top_k

    def rerank(self, query: str, hits: list[SearchHit], top_k: int) -> list[SearchHit]:
        del query
        kept = [replace(h, score=0.95) for h in hits if h.filename == self.keep_filename]
        return kept[: min(top_k, self.top_k)]


def test_capture_rag_context_normal_question_and_truncation(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()
    long_secret_tail = "Z" * (_CAPTURE_MAX_CHUNK_CHARS + 120)
    chunk_text = f"Remote work policy allows two days per week. {long_secret_tail}"

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            # Ingest directly via store or file with chunk_size > 2000 so one chunk exceeds limit
            wide_settings = replace(test_settings, chunk_size=_CAPTURE_MAX_CHUNK_CHARS + 500)
            wide_ingestion = IngestionService(wide_settings, fake_embeddings, store)
            del ingestion
            await wide_ingestion.ingest_file(
                "remote_policy.txt",
                chunk_text.encode("utf-8"),
                department="hr",
                allowed_roles=["admin", "all"],
            )

            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            llm = FakeUsageLLM([("Remote work is allowed two days per week.", 80, 12)])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=False,
                observability=obs,
                model_name="gemini-3.5-flash-lite",
                provider_name="gemini",
                capture_rag_context=True,
            )
            res = await pipeline.ask_with_metrics(
                "What is the remote work policy?",
                role="user",
                match_roles=["all", "hr"],
            )
            assert res.response.insufficient_context is False
        finally:
            await store.close()

    asyncio.run(scenario())
    root = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"][0]
    retrieved = root.attributes["langfuse.observation.metadata.retrieved_context"]
    llm_ctx = root.attributes["langfuse.observation.metadata.llm_context"]

    assert retrieved.startswith("[remote_policy.txt | 0] ")
    assert llm_ctx.startswith("[remote_policy.txt | 0] ")
    assert "Remote work policy allows two days per week." in retrieved
    assert "Remote work policy allows two days per week." in llm_ctx
    assert retrieved.endswith("[truncated]")
    assert llm_ctx.endswith("[truncated]")
    assert "..." not in retrieved
    # Ensure per-chunk truncation is identical across both fields and preserves >1200 chars
    assert retrieved == llm_ctx
    assert len(retrieved) > 1500


def test_capture_rag_context_multiple_retrieve_calls(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "remote_policy.txt",
                b"Remote work policy allows two days per week from home.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            await ingestion.ingest_file(
                "vacation_policy.txt",
                b"Annual vacation leave provides 20 days per year.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            llm = FakeUsageLLM([
                ('{"sub_questions": ["remote work days", "annual vacation leave"]}', 40, 12),
                ("Remote work is two days per week and vacation is 20 days per year.", 90, 15),
            ])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=True,
                max_sub_questions=5,
                observability=obs,
                capture_rag_context=True,
            )
            res = await pipeline.ask_with_metrics(
                "What is the remote work policy, and what is the annual vacation leave?",
                role="user",
                match_roles=["all", "hr"],
            )
            assert res.response.insufficient_context is False
        finally:
            await store.close()

    asyncio.run(scenario())
    spans = exporter.get_finished_spans()
    retrieve_spans = [s for s in spans if s.name == "rag.retrieve"]
    assert len(retrieve_spans) == 2

    root = [s for s in spans if s.name == "rag.ask"][0]
    retrieved = root.attributes["langfuse.observation.metadata.retrieved_context"]
    assert "[remote_policy.txt | 0] Remote work policy allows two days per week from home." in retrieved
    assert "[vacation_policy.txt | 0] Annual vacation leave provides 20 days per year." in retrieved


def test_capture_rag_context_chunk_dropped_by_rerank(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "keep_doc.txt",
                b"Remote work policy allows two office days per week.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            await ingestion.ingest_file(
                "drop_doc.txt",
                b"Remote onboarding checklist mentions password reset and office policy.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=_KeepOnlyFilenameReranker("keep_doc.txt", top_k=5),
                rerank_top_k=5,
                observability=obs,
            )
            llm = FakeUsageLLM([("Remote work allows two office days per week.", 70, 10)])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=False,
                observability=obs,
                capture_rag_context=True,
            )
            res = await pipeline.ask_with_metrics(
                "What is the remote work policy?",
                role="user",
                match_roles=["all", "hr"],
            )
            assert res.response.insufficient_context is False
        finally:
            await store.close()

    asyncio.run(scenario())
    root = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"][0]
    retrieved = root.attributes["langfuse.observation.metadata.retrieved_context"]
    llm_ctx = root.attributes["langfuse.observation.metadata.llm_context"]

    assert "[keep_doc.txt | 0]" in retrieved
    assert "[drop_doc.txt | 0]" in retrieved
    assert "Remote onboarding checklist mentions password reset" in retrieved

    assert "[keep_doc.txt | 0]" in llm_ctx
    assert "[drop_doc.txt | 0]" not in llm_ctx
    assert "Remote onboarding checklist mentions password reset" not in llm_ctx


def test_capture_rag_context_greeting_and_no_results_record_none(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "remote_policy.txt",
                b"Remote work policy allows two days per week.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.95,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=FakeUsageLLM([]),
                enable_query_decomposition=False,
                observability=obs,
                capture_rag_context=True,
            )
            await pipeline.ask_with_metrics("hy, who are you?", role="user", match_roles=["all"])
            await pipeline.ask_with_metrics(
                "Tell me about quantum submarine recipes",
                role="user",
                match_roles=["all"],
            )
        finally:
            await store.close()

    asyncio.run(scenario())
    roots = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"]
    assert len(roots) == 2
    for root in roots:
        assert root.attributes["langfuse.observation.metadata.retrieved_context"] == "(none)"
        assert root.attributes["langfuse.observation.metadata.llm_context"] == "(none)"


def test_capture_rag_context_never_records_restricted_documents(test_settings, fake_embeddings):
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "exec_comp.txt",
                b"Executive bonus pool secret payout is $9,000,000.",
                department="executive",
                allowed_roles=["admin"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=FakeUsageLLM([]),
                enable_query_decomposition=False,
                observability=obs,
                capture_rag_context=True,
            )
            # Only restricted doc matches keywords -> user must get "(none)" and never see secret text
            await pipeline.ask_with_metrics(
                "What is the executive bonus secret payout?",
                role="user",
                match_roles=["all", "hr"],
            )

            # Now also ingest an accessible HR doc containing overlapping words -> only HR doc is captured
            await ingestion.ingest_file(
                "hr_benefits.txt",
                b"Annual bonus policy applies to eligible employees.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            llm = FakeUsageLLM([("Annual bonus policy applies to eligible employees.", 60, 10)])
            pipeline_with_llm = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=False,
                observability=obs,
                capture_rag_context=True,
            )
            await pipeline_with_llm.ask_with_metrics(
                "What is the executive bonus policy?",
                role="user",
                match_roles=["all", "hr"],
            )
        finally:
            await store.close()

    asyncio.run(scenario())
    roots = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"]
    assert len(roots) == 2

    blocked_only = roots[0]
    assert blocked_only.attributes["langfuse.observation.metadata.retrieved_context"] == "(none)"
    assert blocked_only.attributes["langfuse.observation.metadata.llm_context"] == "(none)"

    mixed = roots[1]
    for field_name in (
        "langfuse.observation.metadata.retrieved_context",
        "langfuse.observation.metadata.llm_context",
    ):
        val = mixed.attributes[field_name]
        assert "hr_benefits.txt" in val
        assert "exec_comp.txt" not in val
        assert "9,000,000" not in val


def test_capture_rag_context_off_by_default_and_disabled_outside_dev(
    test_settings, fake_embeddings, monkeypatch
):
    # Setting off by default and ignored outside development
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INTERNAL_API_KEY", "test-prod-secret")
    monkeypatch.setenv("CAPTURE_RAG_CONTEXT", "true")
    assert load_settings().capture_rag_context is False

    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("CAPTURE_RAG_CONTEXT", raising=False)
    assert load_settings().capture_rag_context is False

    monkeypatch.setenv("CAPTURE_RAG_CONTEXT", "true")
    assert load_settings().capture_rag_context is True

    # Pipeline with capture_rag_context=False does not record either attribute
    obs, exporter = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "remote_policy.txt",
                b"Remote work policy allows two days per week.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=FakeUsageLLM([("Two days per week.", 50, 8)]),
                enable_query_decomposition=False,
                observability=obs,
            )
            await pipeline.ask_with_metrics(
                "What is the remote work policy?",
                role="user",
                match_roles=["all", "hr"],
            )
        finally:
            await store.close()

    asyncio.run(scenario())
    root = [s for s in exporter.get_finished_spans() if s.name == "rag.ask"][0]
    assert "langfuse.observation.metadata.retrieved_context" not in root.attributes
    assert "langfuse.observation.metadata.llm_context" not in root.attributes


def test_capture_rag_context_failure_never_breaks_answer(test_settings, fake_embeddings, monkeypatch):
    import app.rag_pipeline as rp

    obs, _ = _make_memory_observability()

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "remote_policy.txt",
                b"Remote work policy allows two days per week.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.1,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=None,
                rerank_top_k=5,
                observability=obs,
            )
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=FakeUsageLLM([("Two days per week.", 50, 8)]),
                enable_query_decomposition=False,
                observability=obs,
                capture_rag_context=True,
            )
            monkeypatch.setattr(rp, "_format_trace_chunks", lambda *a, **kw: 1 / 0)
            res = await pipeline.ask_with_metrics(
                "What is the remote work policy?",
                role="user",
                match_roles=["all", "hr"],
            )
            assert res.response.answer == "Two days per week."
            assert res.response.insufficient_context is False
        finally:
            await store.close()

    asyncio.run(scenario())


def test_span_records_exception_only_once():
    obs, exporter = _make_memory_observability()
    with pytest.raises(RuntimeError):
        with obs.start_span("rag.ask"):
            raise RuntimeError("boom")

    span = exporter.get_finished_spans()[0]
    assert [event.name for event in span.events] == ["exception"]
    assert span.status.description == "RuntimeError"

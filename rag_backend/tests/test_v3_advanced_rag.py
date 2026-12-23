"""Unit tests for V3 semantic chunking, hybrid BM25+vector RRF, reranking, and query decomposition."""

import asyncio
from dataclasses import replace

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.qdrant_store import SearchHit
from app.query_planner import is_likely_compound_query, plan_query
from app.rag_pipeline import RAGPipeline
from app.retriever import VectorRetriever, tokenize_for_bm25
from app.text_chunker import semantic_chunk_text
from tests.conftest import make_memory_store


class SequenceUsageLLM:
    """Fake LLM returning queued responses while recording calls and token usage."""

    model_name = "fake-v3-llm"

    def __init__(self, replies: list[tuple[str, int, int]]) -> None:
        self._replies = list(replies)
        self.calls: list[tuple[str, str]] = []

    async def generate_with_usage(self, system_prompt: str, user_prompt: str) -> LLMResult:
        self.calls.append((system_prompt, user_prompt))
        content, p_tok, c_tok = self._replies.pop(0)
        return LLMResult(
            content=content,
            prompt_tokens=p_tok,
            completion_tokens=c_tok,
            total_tokens=p_tok + c_tok,
        )

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        res = await self.generate_with_usage(system_prompt, user_prompt)
        return res.content


class KeywordBoostReranker:
    """Deterministic fake reranker preferring chunks containing the exact query word."""

    def __init__(self, target_keyword: str) -> None:
        self.target_keyword = target_keyword.lower()

    def rerank(self, query: str, hits: list[SearchHit], top_k: int) -> list[SearchHit]:
        del query
        ordered = sorted(
            hits,
            key=lambda h: (1 if self.target_keyword in h.text.lower() else 0, h.score),
            reverse=True,
        )
        return [replace(h, score=0.95 if self.target_keyword in h.text.lower() else 0.2) for h in ordered[:top_k]]


def test_semantic_chunking_respects_topic_shift_and_min_max_guards():
    unit_a = "HR parental leave grants twelve paid weeks for new parents. " * 6
    unit_b = "Engineering SEV1 incident response triggers immediate PagerDuty escalation. " * 6
    unit_c = "Short note."
    text = f"{unit_a.strip()}\n\n{unit_b.strip()}\n\n{unit_c}"

    # Orthogonal vectors force a semantic topic shift between unit_a and unit_b
    def fake_unit_embed(units: list[str]) -> list[list[float]]:
        vectors = []
        for u in units:
            if "parental" in u:
                vectors.append([1.0, 0.0, 0.0])
            elif "SEV1" in u:
                vectors.append([0.0, 1.0, 0.0])
            else:
                vectors.append([0.0, 1.0, 0.0])
        return vectors

    chunks = semantic_chunk_text(
        text,
        embed_fn=fake_unit_embed,
        max_chunk_size=500,
        min_chunk_size=120,
        chunk_overlap=50,
        similarity_threshold=0.55,
    )
    assert len(chunks) >= 2
    assert all(len(c) <= 500 for c in chunks)
    assert "parental leave" in chunks[0]
    assert any("SEV1" in c for c in chunks[1:])
    # Tiny trailing "Short note." gets merged rather than becoming a tiny orphan chunk
    assert all(c != "Short note." for c in chunks)


def test_bm25_tokenizer_preserves_codes_numbers_and_hex():
    tokens = tokenize_for_bm25("What is FY2026 SEV1 budget $948 and brand color #0B1F3A?")
    assert "fy2026" in tokens
    assert "sev1" in tokens
    assert "$948" in tokens
    assert "#0b1f3a" in tokens
    assert "what" not in tokens


def test_hybrid_rrf_reranker_and_acl_isolation(test_settings, fake_embeddings):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(
                replace(test_settings, use_semantic_chunking=False),
                fake_embeddings,
                store,
            )
            # Use a marketing doc containing vocab words so unrelated pancakes query has 0 cosine & 0 BM25 overlap
            await ingestion.ingest_file(
                "brand.txt",
                b"Primary brand office policy accent color code is #0B1F3A and logo margin is 16px.",
                department="marketing",
                allowed_roles=["admin", "marketing"],
            )
            await ingestion.ingest_file(
                "secret.txt",
                b"Confidential executive FY2026 target with #0B1F3A board deck.",
                department="executive",
                allowed_roles=["admin"],
            )
            for idx in range(5):
                await ingestion.ingest_file(
                    f"filler_{idx}.txt",
                    f"Remote work policy days week office checklist item {idx}.".encode("utf-8"),
                    department="marketing",
                    allowed_roles=["admin", "marketing"],
                )

            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=5,
                min_similarity_score=0.25,
                use_hybrid_search=True,
                candidate_k=15,
                reranker=KeywordBoostReranker("#0B1F3A"),
                rerank_top_k=3,
            )

            # Marketing gets brand.txt at rank 1, trimmed to <= 3, and NEVER sees secret.txt
            hits = await retriever.retrieve(
                "office policy color code #0B1F3A logo margin",
                role="user",
                match_roles=["all", "marketing"],
            )
            assert 1 <= len(hits) <= 3
            assert hits[0].filename == "brand.txt"
            assert all(h.filename != "secret.txt" for h in hits)

            # Completely unrelated query (using an orthogonal vocab word "vacation") short-circuits to []
            none_hits = await retriever.retrieve(
                "vacation chocolate pancakes",
                role="user",
                match_roles=["all", "marketing"],
            )
            assert none_hits == []
        finally:
            await store.close()

    asyncio.run(scenario())


def test_query_planner_skips_single_and_caps_compound():
    assert is_likely_compound_query("How many sick days do employees get?") is False
    assert is_likely_compound_query("What is the PTO policy? And what is the SEV1 bonus?") is True
    assert is_likely_compound_query("Tell me the refund window as well as the governing law.") is True

    async def scenario():
        single_llm = SequenceUsageLLM([])
        single_plan = await plan_query("How many sick days do employees get?", single_llm)
        assert single_plan.llm_calls == 0
        assert single_plan.sub_questions == ["How many sick days do employees get?"]

        compound_llm = SequenceUsageLLM([
            (
                '{"sub_questions": ["q1", "q2", "q3", "q4", "q5", "q6", "q7"]}',
                60,
                25,
            )
        ])
        comp_plan = await plan_query(
            "What is q1? And what is q2?",
            compound_llm,
            enabled=True,
            max_sub_questions=5,
        )
        assert comp_plan.llm_calls == 1
        assert comp_plan.total_tokens == 85
        assert len(comp_plan.sub_questions) == 5

        bad_json_llm = SequenceUsageLLM([("not valid json", 30, 10)])
        fallback_plan = await plan_query("What is A? And what is B?", bad_json_llm)
        assert fallback_plan.sub_questions == ["What is A? And what is B?"]

    asyncio.run(scenario())


def test_rag_pipeline_compound_parallel_retrieval_and_combined_tokens(test_settings, fake_embeddings):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(
                replace(test_settings, use_semantic_chunking=False),
                fake_embeddings,
                store,
            )
            await ingestion.ingest_file(
                "hr.txt",
                b"Core collaboration hours are 10 AM to 4 PM local time.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            await ingestion.ingest_file(
                "ops.txt",
                b"Primary AWS production region is us-east-1.",
                department="operations",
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
                rerank_top_k=3,
            )

            llm = SequenceUsageLLM([
                (
                    '{"sub_questions": ["core collaboration hours", "primary AWS production region", "company jet budget"]}',
                    70,
                    20,
                ),
                (
                    "- **Core hours:** 10 AM to 4 PM [hr.txt].\n"
                    "- **AWS region:** us-east-1 [ops.txt].\n"
                    "- **Jet budget:** Insufficient information in the uploaded documents.",
                    200,
                    45,
                ),
            ])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=True,
                max_sub_questions=5,
            )

            res = await pipeline.ask_with_metrics(
                "What are core collaboration hours? What is the primary AWS region? And what is the jet budget?",
                role="user",
                match_roles=["all", "operations"],
            )
            assert res.response.insufficient_context is False
            assert res.response.answer != INSUFFICIENT_CONTEXT_MESSAGE
            assert "**" not in res.response.answer
            assert "hr.txt" not in res.response.answer
            assert "ops.txt" not in res.response.answer
            assert "hr.txt" in res.retrieved_sources
            assert "ops.txt" in res.retrieved_sources
            assert res.llm_calls == 2
            assert res.prompt_tokens == 270
            assert res.completion_tokens == 65
            assert res.total_tokens == 335
            assert len(res.sub_questions) == 3
        finally:
            await store.close()

    asyncio.run(scenario())

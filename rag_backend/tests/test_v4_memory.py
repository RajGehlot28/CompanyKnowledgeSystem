"""Unit tests for V4 short-term session memory and merged plan_query(question, history)."""

import asyncio

from fastapi.testclient import TestClient
from pydantic import ValidationError
import pytest

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.main import create_app
from app.query_planner import _normalize_history, plan_query
from app.rag_pipeline import RAGPipeline
from app.retriever import VectorRetriever
from app.schemas import AskRequest
from tests.conftest import make_memory_store


class SequenceUsageLLM:
    """Fake LLM returning queued responses while recording calls and token usage."""

    model_name = "fake-v4-llm"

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


def test_normalize_history_caps_at_ten_messages_and_drops_invalid():
    raw = [
        {"role": "system", "content": "ignored"},
        {"role": "user", "content": "  "},
    ] + [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"msg {i}"}
        for i in range(14)
    ]
    cleaned = _normalize_history(raw)
    assert len(cleaned) == 10
    assert cleaned[0] == ("user", "msg 4")
    assert cleaned[-1] == ("assistant", "msg 13")


def test_ask_request_rejects_history_over_ten_messages():
    with pytest.raises(ValidationError):
        AskRequest(
            question="Follow-up?",
            role="user",
            history=[{"role": "user", "content": f"m{i}"} for i in range(11)],
        )


def test_plan_query_skips_turn1_single_and_merges_followup_with_compound():
    async def scenario():
        # Turn-1 single query -> 0 planner calls
        turn1_llm = SequenceUsageLLM([])
        p1 = await plan_query("What is the domestic hotel cap?", turn1_llm, history=[])
        assert p1.llm_calls == 0
        assert p1.sub_questions == ["What is the domestic hotel cap?"]

        # Follow-up single query -> 1 merged planner call returning 1 rewritten query
        history = [
            {"role": "user", "content": "What is the domestic hotel limit?"},
            {"role": "assistant", "content": "The domestic hotel limit is $200 per night."},
        ]
        followup_llm = SequenceUsageLLM([
            ('{"sub_questions": ["What is the international hotel limit?"]}', 80, 18)
        ])
        p2 = await plan_query("What about international?", followup_llm, history=history)
        assert p2.llm_calls == 1
        assert p2.sub_questions == ["What is the international hotel limit?"]
        assert "domestic hotel limit" in followup_llm.calls[0][1]

        # Follow-up compound query -> still ONLY 1 planner call (rewrite + split merged!)
        compound_llm = SequenceUsageLLM([
            (
                '{"sub_questions": ["international hotel cap", "international meal per diem"]}',
                95,
                22,
            )
        ])
        p3 = await plan_query(
            "What about international hotel and meals?",
            compound_llm,
            history=history,
        )
        assert p3.llm_calls == 1
        assert len(p3.sub_questions) == 2

        # Invalid JSON falls back safely to original question
        bad_llm = SequenceUsageLLM([("broken output", 40, 10)])
        p4 = await plan_query("And meals?", bad_llm, history=history)
        assert p4.sub_questions == ["And meals?"]

    asyncio.run(scenario())


def test_pipeline_followup_surfaces_resolved_question_and_preserves_acl(
    test_settings, fake_embeddings
):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "travel.txt",
                b"International hotel cap is $300 per night and meals per diem is $95 per day.",
                department="hr",
                allowed_roles=["admin", "all"],
            )
            await ingestion.ingest_file(
                "exec_secret.txt",
                b"Executive jet travel allowance is $50000 per quarter.",
                department="executive",
                allowed_roles=["admin"],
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
            )
            llm = SequenceUsageLLM([
                ('{"sub_questions": ["international hotel cap"]}', 70, 15),
                ("The international hotel cap is $300 per night.", 160, 20),
                ('{"sub_questions": ["executive jet travel allowance"]}', 60, 12),
            ])
            pipeline = RAGPipeline(
                retriever=retriever,
                llm_provider=llm,
                enable_query_decomposition=True,
                max_sub_questions=5,
            )

            history = [
                {"role": "user", "content": "What is the domestic hotel cap?"},
                {"role": "assistant", "content": "The domestic hotel cap is $200 per night."},
            ]
            res = await pipeline.ask_with_metrics(
                "What about international?",
                role="user",
                match_roles=["all", "hr"],
                history=history,
            )
            assert res.response.insufficient_context is False
            assert res.llm_calls == 2  # 1 merged planner + 1 synthesis
            assert res.prompt_tokens == 230
            assert "Resolved Question: international hotel cap" in llm.calls[1][1]

            # Employee follow-up probing admin-only executive doc stays strictly ACL-blocked (0 leaks)
            blocked = await pipeline.ask_with_metrics(
                "What about executive jet allowance?",
                role="user",
                match_roles=["all", "hr"],
                history=history,
            )
            assert blocked.response.answer == INSUFFICIENT_CONTEXT_MESSAGE
            assert blocked.response.insufficient_context is True
            assert blocked.retrieved_sources == []
            assert blocked.llm_calls == 1  # planner only, no synthesis call on 0 hits
        finally:
            await store.close()

    asyncio.run(scenario())


def test_assistant_identity_and_greeting_meta_replies(test_settings, fake_embeddings):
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
            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.25)
            llm = SequenceUsageLLM([("Employees may work remotely two days per week.", 80, 12)])
            pipeline = RAGPipeline(retriever=retriever, llm_provider=llm, enable_query_decomposition=True)

            # Pure identity & greeting return clean replies with 0 LLM calls
            who = await pipeline.ask_with_metrics("hy, who are you?", role="admin", match_roles=["admin"])
            assert who.response.insufficient_context is False
            assert "Enterprise Knowledge Assistant" in who.response.answer
            assert who.llm_calls == 0
            assert who.response.citations == []

            greet = await pipeline.ask_with_metrics("hello!", role="user", match_roles=["all", "hr"])
            assert greet.llm_calls == 0
            assert "Enterprise Knowledge Assistant" in greet.response.answer

            thanks = await pipeline.ask_with_metrics("thanks", role="user", match_roles=["all", "hr"])
            assert thanks.llm_calls == 0
            assert "welcome" in thanks.response.answer.lower()

            # Mixed greeting + real question still goes through normal RAG retrieval
            mixed = await pipeline.ask_with_metrics(
                "hi, what is the remote work policy?",
                role="user",
                match_roles=["all", "hr"],
            )
            assert mixed.llm_calls == 1
            assert "two days" in mixed.response.answer
        finally:
            await store.close()

    asyncio.run(scenario())


def test_api_ask_forwards_history_to_pipeline(test_settings, fake_embeddings):
    store = make_memory_store()
    llm = SequenceUsageLLM([
        ('{"sub_questions": ["remote work days"]}', 40, 10),
        ("Employees may work remotely two days per week.", 100, 15),
    ])

    async def seed():
        ingestion = IngestionService(test_settings, fake_embeddings, store)
        await ingestion.ingest_file(
            "policy.txt",
            b"Remote work policy allows two days per week from home.",
            department="hr",
            allowed_roles=["admin", "all"],
        )

    asyncio.run(seed())
    app = create_app(
        settings=test_settings,
        embedding_provider=fake_embeddings,
        vector_store=store,
        llm_provider=llm,
    )
    with TestClient(app) as client:
        resp = client.post(
            "/ask",
            headers={
                "X-Internal-API-Key": test_settings.internal_api_key,
                "X-User-Role": "user",
                "X-Allowed-Roles": "all,hr",
            },
            json={
                "question": "How many days?",
                "role": "user",
                "allowed_roles": ["all", "hr"],
                "history": [
                    {"role": "user", "content": "Do we have a remote work policy?"},
                    {"role": "assistant", "content": "Yes, remote work is allowed."},
                ],
            },
        )
        assert resp.status_code == 200
        assert resp.json()["insufficient_context"] is False
        assert "remote work policy" in llm.calls[0][1]

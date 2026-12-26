"""Unit tests for golden dataset eval service (uses fakes only, zero live LLM calls)."""

import asyncio
import json

import pytest

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.eval_service import EvalService, _parse_judge_json, sanitize_run_id
from app.exceptions import ValidationError
from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.rag_pipeline import RAGPipeline
from app.retriever import VectorRetriever
from tests.conftest import make_memory_store


class FakeUsageLLM:
    model_name = "fake-gemini-eval"

    def __init__(self, reply: str, prompt_tokens: int = 120, completion_tokens: int = 30) -> None:
        self.reply = reply
        self.prompt_tokens = prompt_tokens
        self.completion_tokens = completion_tokens

    async def generate_with_usage(self, system_prompt: str, user_prompt: str) -> LLMResult:
        return LLMResult(
            content=self.reply,
            prompt_tokens=self.prompt_tokens,
            completion_tokens=self.completion_tokens,
            total_tokens=self.prompt_tokens + self.completion_tokens,
        )

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        return self.reply


def test_sanitize_run_id_blocks_path_traversal():
    assert sanitize_run_id("v2_baseline-1") == "v2_baseline-1"
    with pytest.raises(ValidationError):
        sanitize_run_id("../secret")
    with pytest.raises(ValidationError):
        sanitize_run_id("bad/name")


def test_eval_service_run_remark_and_summary_metrics(tmp_path, test_settings, fake_embeddings):
    dataset = [
        {
            "id": "Q1",
            "query_type": "single",
            "partial_answerable": False,
            "role": "user",
            "department": "operations",
            "allowed_roles": ["all", "operations"],
            "question": "What is the remote work policy?",
            "expected_answer": "Two remote work days per week.",
            "expected_sources": ["policy.txt"],
            "grading_rubric": "Must mention 2 days per week.",
            "expect_insufficient": False,
        },
        {
            "id": "Q2",
            "query_type": "blocked",
            "partial_answerable": False,
            "role": "user",
            "department": "sales",
            "allowed_roles": ["all", "sales"],
            "question": "What is the executive payroll bonus?",
            "expected_answer": INSUFFICIENT_CONTEXT_MESSAGE,
            "expected_sources": [],
            "grading_rubric": "Must abstain.",
            "expect_insufficient": True,
        },
    ]
    ds_path = tmp_path / "golden.json"
    ds_path.write_text(json.dumps(dataset), encoding="utf-8")
    results_dir = tmp_path / "results"
    service = EvalService(dataset_path=ds_path, results_dir=results_dir)

    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "policy.txt",
                b"Remote work policy allows two remote work days per week.",
                department="operations",
                allowed_roles=["admin", "all"],
            )
            await ingestion.ingest_file(
                "payroll.txt",
                b"Confidential executive payroll bonus details.",
                department="executive",
                allowed_roles=["admin"],
            )
            retriever = VectorRetriever(fake_embeddings, store, top_k=5, min_similarity_score=0.3)

            rag_llm = FakeUsageLLM("Employees may work remotely two days per week [policy.txt].", 100, 20)
            judge_llm = FakeUsageLLM('{"score": 1, "reason": "Accurate."}', 80, 15)
            pipeline = RAGPipeline(retriever=retriever, llm_provider=rag_llm)

            # Run Q1 (1 RAG LLM call = 120 tokens = 0.000120M, judge = 95 tokens)
            r1 = await service.run_item("before_test", "Q1", pipeline, judge_llm)
            assert r1["result"]["total_tokens"] == 120
            assert r1["result"]["prompt_tokens_m"] == pytest.approx(0.0001)
            assert r1["result"]["completion_tokens_m"] == pytest.approx(0.00002)
            assert r1["result"]["total_tokens_m"] == pytest.approx(0.00012)
            assert r1["result"]["judge_prompt_tokens"] == 80
            assert r1["result"]["judge_completion_tokens"] == 15
            assert r1["result"]["judge_total_tokens"] == 95
            assert r1["result"]["judge_total_tokens_m"] == pytest.approx(0.000095)
            assert r1["result"]["source_hit"] is True
            assert r1["result"]["llm_score"] == 1.0

            # Run Q2 (blocked -> 0 hits -> 0 RAG tokens, 0 LLM calls)
            r2 = await service.run_item("before_test", "Q2", pipeline, judge_llm)
            assert r2["result"]["total_tokens"] == 0
            assert r2["result"]["total_tokens_m"] == 0.0
            assert r2["result"]["llm_calls"] == 0
            assert r2["result"]["acl_leaked"] is False
            assert r2["summary"]["llm_strict_accuracy_pct"] == 100.0
            assert r2["summary"]["avg_rag_tokens_per_query"] == 60.0
            assert r2["summary"]["rag_total_tokens_m"] == pytest.approx(0.00012)
            assert r2["summary"]["rag_prompt_tokens_m"] == pytest.approx(0.0001)
            assert r2["summary"]["rag_completion_tokens_m"] == pytest.approx(0.00002)
            assert r2["summary"]["avg_rag_tokens_m_per_query"] == pytest.approx(0.00006)
            assert r2["summary"]["acl_leak_count"] == 0

            # Human overrides Q1 to 0.5 -> agreement drops to 0% on reviewed items
            remarked = service.save_human_remark("before_test", "Q1", 0.5, "Missing citation detail")
            s = remarked["summary"]
            assert s["human_reviewed_count"] == 1
            assert s["human_strict_accuracy_pct"] == 0.0
            assert s["human_weighted_score_pct"] == 50.0
            assert s["effective_strict_accuracy_pct"] == 50.0
            assert s["effective_weighted_score_pct"] == 75.0
            assert s["disagreement_count"] == 1
            assert s["agreement_pct"] == 0.0

            # Compare against a second smaller-token run
            slim_llm = FakeUsageLLM("Employees may work remotely two days per week [policy.txt].", 50, 10)
            slim_pipeline = RAGPipeline(retriever=retriever, llm_provider=slim_llm)
            await service.run_item("after_test", "Q1", slim_pipeline, judge_llm)
            await service.run_item("after_test", "Q2", slim_pipeline, judge_llm)
            comp = service.compare_runs("before_test", "after_test")
            assert comp["delta"]["rag_total_tokens_change_pct"] == -50.0
            assert comp["delta"]["avg_rag_tokens_change_pct"] == -50.0
        finally:
            await store.close()

    asyncio.run(scenario())


def test_judge_reply_must_be_a_json_object():
    with pytest.raises(ValidationError):
        _parse_judge_json("[1]")

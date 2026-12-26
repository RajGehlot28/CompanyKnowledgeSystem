"""Tests for priority and severity labels that the source does not state."""

import asyncio

import pytest

from app.label_check import find_unsupported_labels
from app.llm_service import LLMResult
from app.rag_pipeline import RAGPipeline
from tests.test_answer_quality import make_hit, make_retriever

PLANS = (
    "SLA highlights\nPro\n99.9%\n4 hours\nOn-call for Sev-1\nEnterprise\n99.99%\n1 hour\n24/7\n"
    "Severity 1 incidents receive a status-page update every 30\nminutes until resolved."
)
INTERNAL = "P1   Company-wide outage   15 minutes   4 business hours\nP2   Team blocked   1 hour   1 business day"
RUNBOOK = "SEV1\nFull outage\n5 minutes\nEvery 20 minutes\nSEV2\nDegraded\n15 minutes"
SOURCES = [PLANS, INTERNAL, RUNBOOK]


@pytest.mark.parametrize(
    "answer",
    [
        "P1 (Severity 1) first response is 1 hour for Enterprise.",
        "Severity 1 incidents have a first response time of 1 hour for Enterprise.",
        "P2 requests are answered in 15 minutes.",
    ],
)
def test_label_from_another_row_is_reported(answer):
    assert find_unsupported_labels(answer, SOURCES)


@pytest.mark.parametrize(
    "answer",
    [
        "P1 requests get a first response in 15 minutes and are resolved in 4 business hours.",
        "SEV1 must be acknowledged within 5 minutes, with updates every 20 minutes.",
        "Severity 1 incidents get a status-page update every 30 minutes.",
        "First response is 4 hours on Pro and 1 hour on Enterprise.",
        "The documents do not link 1 hour to P1.",
    ],
)
def test_supported_answers_pass(answer):
    assert find_unsupported_labels(answer, SOURCES) == []


class ScriptedLLM:
    def __init__(self, *answers):
        self.answers = list(answers)
        self.prompts = []

    async def generate_with_usage(self, system_prompt, user_prompt):
        self.prompts.append(user_prompt)
        return LLMResult(content=self.answers.pop(0), total_tokens=10)


def ask(llm):
    pipeline = RAGPipeline(make_retriever([make_hit("plans", 1, PLANS, 0.9)]), llm)
    return asyncio.run(pipeline.ask_with_metrics("Severity 1 response hours", role="admin"))


def test_wrong_label_is_corrected_once():
    llm = ScriptedLLM("Severity 1 response is 1 hour.", "Enterprise response is 1 hour.")
    result = ask(llm)
    assert result.response.answer == "Enterprise response is 1 hour."
    assert (result.llm_calls, result.total_tokens) == (2, 20)
    # The gateway reads this to enforce the daily token limit
    assert result.response.total_tokens == 20


def test_answer_says_so_when_the_correction_is_still_wrong():
    llm = ScriptedLLM("Severity 1 response is 1 hour.", "Severity 1 response is 1 hour.")
    assert ask(llm).response.answer.endswith("The documents do not link 1 hour to Severity 1.")


def test_supported_answer_costs_one_call():
    assert ask(ScriptedLLM("Enterprise response is 1 hour.")).llm_calls == 1

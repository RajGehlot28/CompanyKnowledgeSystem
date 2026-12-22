"""Shared fixtures and deterministic test doubles for RAG backend tests."""

import math
import re

import pytest
from qdrant_client import AsyncQdrantClient

from app.config import Settings
from app.qdrant_store import QdrantStore

TEST_INTERNAL_KEY = "test-internal-secret-123456"
_VOCAB = (
    "remote",
    "work",
    "policy",
    "days",
    "week",
    "office",
    "vacation",
    "leave",
    "annual",
    "payroll",
    "bonus",
    "executive",
    "confidential",
    "security",
    "password",
    "reset",
    "benefits",
    "health",
    "insurance",
    "onboarding",
)
_DIM = len(_VOCAB)


class DeterministicEmbeddingProvider:
    """Fast keyword-frequency embedding model producing normalized cosine vectors."""

    model_name = "test-deterministic"
    dimension = _DIM

    def _encode_one(self, text: str) -> list[float]:
        tokens = re.findall(r"[a-z]+", text.lower())
        vec = [0.0] * _DIM
        for idx, word in enumerate(_VOCAB):
            vec[idx] = float(tokens.count(word))
        norm = math.sqrt(sum(v * v for v in vec))
        if norm == 0.0:
            # Small deterministic fallback vector so zero-match texts still store cleanly
            vec = [0.0] * _DIM
            vec[-1] = 1.0
            return vec
        return [v / norm for v in vec]

    def embed_texts(self, texts: list[str]) -> list[list[float]]:
        return [self._encode_one(t) for t in texts]

    def embed_query(self, query: str) -> list[float]:
        return self._encode_one(query)


class RecordingLLMProvider:
    """Fake LLM that records prompts so tests can verify grounding and statelessness."""

    model_name = "test-llm"

    def __init__(self, reply: str | None = None) -> None:
        self.reply = reply
        self.calls: list[tuple[str, str]] = []

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        self.calls.append((system_prompt, user_prompt))
        if self.reply is not None:
            return self.reply
        return "Based on the provided documents, remote work is allowed two days per week [policy.txt]."


def make_test_settings() -> Settings:
    return Settings(
        app_env="testing",
        internal_api_key=TEST_INTERNAL_KEY,
        qdrant_collection="test_enterprise_knowledge",
        embedding_provider="sentence_transformers",
        embedding_model="test-deterministic",
        embedding_dimension=_DIM,
        chunk_size=250,
        chunk_overlap=40,
        min_chunk_size=60,
        top_k=5,
        min_similarity_score=0.3,
        max_file_size_mb=1,
        max_files_per_upload=5,
        _secrets=(TEST_INTERNAL_KEY,),
    )


def make_memory_store() -> QdrantStore:
    client = AsyncQdrantClient(location=":memory:")
    return QdrantStore(
        collection_name="test_enterprise_knowledge",
        vector_size=_DIM,
        client=client,
    )


@pytest.fixture
def test_settings() -> Settings:
    return make_test_settings()


@pytest.fixture
def fake_embeddings() -> DeterministicEmbeddingProvider:
    return DeterministicEmbeddingProvider()


@pytest.fixture
def fake_llm() -> RecordingLLMProvider:
    return RecordingLLMProvider()

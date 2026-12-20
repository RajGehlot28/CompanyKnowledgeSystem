"""Tests for embedding provider configuration and generation."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest

from app.config import Settings
from app.embedding_service import (
    OpenAIEmbeddingProvider,
    SentenceTransformerEmbeddingProvider,
    create_embedding_provider,
)
from app.exceptions import EmbeddingError


def test_sentence_transformer_provider_encodes_texts_and_query():
    provider = SentenceTransformerEmbeddingProvider(model_name="fake-model", dimension=3)
    fake_model = MagicMock()
    fake_model.encode.return_value = np.array([[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]])
    provider._model = fake_model

    vectors = provider.embed_texts(["hello", "world"])
    assert len(vectors) == 2
    assert len(vectors[0]) == 3

    fake_model.encode.return_value = np.array([[0.7, 0.8, 0.9]])
    query_vec = provider.embed_query("hello?")
    assert query_vec == [0.7, 0.8, 0.9]


def test_openai_provider_requires_api_key():
    with pytest.raises(EmbeddingError):
        OpenAIEmbeddingProvider(api_key="", model_name="text-embedding-3-small")


def test_openai_provider_maps_response_vectors():
    provider = OpenAIEmbeddingProvider(api_key="test-key", model_name="text-embedding-3-small", dimension=2)
    fake_client = MagicMock()
    fake_client.embeddings.create.return_value = SimpleNamespace(
        data=[SimpleNamespace(embedding=[0.25, 0.75])]
    )
    provider._client = fake_client

    vectors = provider.embed_texts(["remote work"])
    assert vectors == [[0.25, 0.75]]


def test_factory_selects_sentence_transformers_by_default():
    settings = Settings(embedding_provider="sentence_transformers")
    provider = create_embedding_provider(settings)
    assert isinstance(provider, SentenceTransformerEmbeddingProvider)

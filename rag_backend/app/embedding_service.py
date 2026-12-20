"""Configurable embedding generation (SentenceTransformers or OpenAI)."""

from typing import Protocol

from app.config import Settings
from app.exceptions import EmbeddingError
from app.logger import get_logger

logger = get_logger(__name__)


class EmbeddingProvider(Protocol):
    """Minimal contract shared by embedding backends."""

    dimension: int
    model_name: str

    def embed_texts(self, texts: list[str]) -> list[list[float]]:
        ...

    def embed_query(self, query: str) -> list[float]:
        ...


class SentenceTransformerEmbeddingProvider:
    """Local embedding generation via sentence-transformers (same default as OmniQuery)."""

    def __init__(self, model_name: str = "all-MiniLM-L6-v2", dimension: int = 384) -> None:
        self.model_name = model_name
        self.dimension = dimension
        self._model = None

    def _get_model(self):
        # Lazy-load so startup and unit tests stay fast until embeddings are requested
        if self._model is None:
            try:
                from sentence_transformers import SentenceTransformer

                logger.info("Loading SentenceTransformer model: %s", self.model_name)
                self._model = SentenceTransformer(self.model_name)
                detected_dim = self._model.get_sentence_embedding_dimension()
                if detected_dim:
                    self.dimension = int(detected_dim)
            except Exception as exc:
                raise EmbeddingError("Failed to initialize SentenceTransformer model.") from exc
        return self._model

    def embed_texts(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        try:
            model = self._get_model()
            vectors = model.encode(texts, show_progress_bar=False)
            return [vec.tolist() for vec in vectors]
        except EmbeddingError:
            raise
        except Exception as exc:
            raise EmbeddingError("Failed to generate text embeddings.") from exc

    def embed_query(self, query: str) -> list[float]:
        vectors = self.embed_texts([query])
        if not vectors:
            raise EmbeddingError("Failed to generate query embedding.")
        return vectors[0]


class OpenAIEmbeddingProvider:
    """Hosted embedding generation via OpenAI Embeddings API."""

    def __init__(self, api_key: str, model_name: str = "text-embedding-3-small", dimension: int = 1536) -> None:
        if not api_key:
            raise EmbeddingError("EMBEDDING_API_KEY or OPENAI_API_KEY is required for OpenAI embeddings.")
        self.model_name = model_name
        self.dimension = dimension
        from openai import OpenAI

        self._client = OpenAI(api_key=api_key)

    def embed_texts(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        try:
            response = self._client.embeddings.create(model=self.model_name, input=texts)
            return [item.embedding for item in response.data]
        except Exception as exc:
            raise EmbeddingError("Failed to generate embeddings from OpenAI.") from exc

    def embed_query(self, query: str) -> list[float]:
        vectors = self.embed_texts([query])
        if not vectors:
            raise EmbeddingError("Failed to generate query embedding.")
        return vectors[0]


def create_embedding_provider(settings: Settings) -> EmbeddingProvider:
    """Build the configured embedding provider."""
    if settings.embedding_provider == "openai":
        return OpenAIEmbeddingProvider(
            api_key=settings.embedding_api_key,
            model_name=settings.embedding_model,
            dimension=settings.embedding_dimension,
        )
    return SentenceTransformerEmbeddingProvider(
        model_name=settings.embedding_model,
        dimension=settings.embedding_dimension,
    )

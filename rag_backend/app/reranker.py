"""Local Cross-Encoder reranking to trim hybrid candidates to the top most relevant chunks."""

from dataclasses import replace
from typing import Protocol

from app.config import Settings
from app.logger import get_logger
from app.qdrant_store import SearchHit

logger = get_logger(__name__)


class Reranker(Protocol):
    """Minimal contract for candidate rerankers."""

    def rerank(self, query: str, hits: list[SearchHit], top_k: int) -> list[SearchHit]:
        ...


class NoOpReranker:
    """Pass-through reranker used when reranking is disabled."""

    def rerank(self, query: str, hits: list[SearchHit], top_k: int) -> list[SearchHit]:
        del query
        return hits[:top_k]


class CrossEncoderReranker:
    """Reranks candidate chunks locally using sentence-transformers CrossEncoder."""

    def __init__(
        self,
        model_name: str = "cross-encoder/ms-marco-MiniLM-L-6-v2",
        min_score: float = -8.0,
    ) -> None:
        self.model_name = model_name
        self.min_score = min_score
        self._model = None
        self._unavailable = False

    def _get_model(self):
        if self._unavailable:
            return None
        if self._model is None:
            try:
                from sentence_transformers import CrossEncoder

                logger.info("Loading CrossEncoder reranker model: %s", self.model_name)
                self._model = CrossEncoder(self.model_name)
            except Exception as exc:
                self._unavailable = True
                logger.warning(
                    "CrossEncoder '%s' unavailable (%s); falling back to RRF rank order.",
                    self.model_name,
                    exc,
                )
                return None
        return self._model

    def rerank(self, query: str, hits: list[SearchHit], top_k: int) -> list[SearchHit]:
        if not hits or top_k <= 0:
            return []

        model = self._get_model()
        if model is None:
            return hits[:top_k]

        try:
            pairs = [(query, hit.text) for hit in hits]
            scores = model.predict(pairs)
            scored_hits = [
                (float(score), idx, hit)
                for idx, (score, hit) in enumerate(zip(scores, hits, strict=True))
            ]
        except Exception as exc:
            logger.warning("Reranking failed (%s); keeping RRF rank order.", exc)
            return hits[:top_k]

        # Sort by CrossEncoder logit descending (tie-break by original RRF rank)
        scored_hits.sort(key=lambda item: (-item[0], item[1]))
        filtered = [
            replace(hit, score=round(max(0.0, min(1.0, 1.0 / (1.0 + pow(2.718281828, -score)))), 4))
            for score, _, hit in scored_hits
            if score >= self.min_score
        ]
        if filtered:
            return filtered[:top_k]
        # Never discard strong hybrid hits completely solely due to a tight logit cutoff
        top_raw = scored_hits[0]
        return [
            replace(
                top_raw[2],
                score=round(max(0.0, min(1.0, 1.0 / (1.0 + pow(2.718281828, -top_raw[0])))), 4),
            )
        ]


def create_reranker(settings: Settings) -> Reranker:
    """Create the configured reranker instance."""
    if settings.reranker_provider == "none":
        return NoOpReranker()
    return CrossEncoderReranker(
        model_name=settings.reranker_model,
        min_score=settings.rerank_min_score,
    )

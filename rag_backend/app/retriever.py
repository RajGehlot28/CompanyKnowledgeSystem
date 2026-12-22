"""Basic vector similarity retriever with ACL pre-filtering."""

from app.embedding_service import EmbeddingProvider
from app.qdrant_store import QdrantStore, SearchHit


class VectorRetriever:
    """Embed a question and fetch top-K authorized chunks from Qdrant."""

    def __init__(
        self,
        embedding_provider: EmbeddingProvider,
        vector_store: QdrantStore,
        top_k: int = 5,
        min_similarity_score: float = 0.25,
    ) -> None:
        self.embedding_provider = embedding_provider
        self.vector_store = vector_store
        self.top_k = top_k
        self.min_similarity_score = min_similarity_score

    async def retrieve(
        self,
        question: str,
        role: str,
        match_roles: list[str] | None = None,
    ) -> list[SearchHit]:
        """Return chunks above the similarity threshold accessible to caller ACL tags."""
        # step-1: embed user question
        query_vector = self.embedding_provider.embed_query(question)

        # step-2: vector similarity search pre-filtered by authorized ACL tags
        raw_hits = await self.vector_store.search(
            query_vector=query_vector,
            top_k=self.top_k,
            role=role,
            match_roles=match_roles,
        )

        # step-3: drop weak matches so unrelated documents do not pollute context
        return [hit for hit in raw_hits if hit.score >= self.min_similarity_score]

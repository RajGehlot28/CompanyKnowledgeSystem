"""Dense and BM25 retrieval with ACL filtering, rank fusion and optional reranking."""

from collections import Counter
import math
import re
from typing import Any

from app.embedding_service import EmbeddingProvider
from app.observability import ObservabilityManager, set_span_attributes
from app.qdrant_store import QdrantStore, SearchHit
from app.reranker import Reranker

_RRF_K = 60
_TOKEN_RE = re.compile(r"(?:#[0-9a-fA-F]{3,8}|\$?\d+(?:[.,]\d+)?%?|FY\d{2,4}|[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*)")
_STOPWORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "could", "did", "do", "does",
    "for", "from", "get", "has", "have", "how", "i", "if", "in", "is", "it", "its", "me",
    "my", "of", "on", "or", "our", "should", "tell", "that", "the", "their", "them", "they",
    "this", "to", "us", "was", "we", "were", "what", "when", "where", "which", "who", "why",
    "will", "with", "would", "you", "your",
})


def tokenize_for_bm25(text: str) -> list[str]:
    """Tokenize text, keeping policy codes, dollar amounts, hex colors and numbers whole."""
    raw = _TOKEN_RE.findall(text.lower())
    return [tok for tok in raw if tok not in _STOPWORDS and (len(tok) > 1 or tok.isdigit())]


def _bm25_rank(
    query: str,
    chunks: list[SearchHit],
    top_k: int,
    k1: float = 1.5,
    b: float = 0.75,
) -> list[tuple[SearchHit, float, int]]:
    """Return the top_k (hit, score, matched query terms) by BM25 score."""
    q_tokens = tokenize_for_bm25(query)
    if not q_tokens or not chunks:
        return []

    q_unique = set(q_tokens)
    doc_tokens = [tokenize_for_bm25(hit.text) for hit in chunks]
    doc_lens = [len(toks) for toks in doc_tokens]
    avgdl = sum(doc_lens) / len(doc_lens) if doc_lens else 1.0
    if avgdl == 0.0:
        return []

    n_docs = len(chunks)
    df: Counter[str] = Counter()
    tf_list: list[Counter[str]] = []
    for toks in doc_tokens:
        counts = Counter(toks)
        tf_list.append(counts)
        for term in q_unique:
            if term in counts:
                df[term] += 1

    idf = {
        term: math.log(((n_docs - df[term] + 0.5) / (df[term] + 0.5)) + 1.0)
        for term in q_unique
        if df[term] > 0
    }
    if not idf:
        return []

    scored: list[tuple[float, int, int]] = []
    for idx, (counts, dl) in enumerate(zip(tf_list, doc_lens, strict=True)):
        score = 0.0
        matched_terms = 0
        for term, term_idf in idf.items():
            tf = counts.get(term, 0)
            if tf <= 0:
                continue
            matched_terms += 1
            denom = tf + k1 * (1.0 - b + b * (dl / avgdl))
            score += term_idf * ((tf * (k1 + 1.0)) / denom)
        if score > 0.0:
            scored.append((score, matched_terms, idx))

    scored.sort(key=lambda item: (-item[0], -item[1], item[2]))
    return [(chunks[idx], score, matched) for score, matched, idx in scored[:top_k]]


def _chunk_key(hit: SearchHit) -> tuple[str, int]:
    return (hit.document_id, hit.chunk_index)


def _fuse_rankings(
    dense_hits: list[SearchHit],
    keyword_hits: list[SearchHit],
    limit: int,
) -> list[SearchHit]:
    """Combine two rankings with Reciprocal Rank Fusion."""
    scores: dict[tuple[str, int], float] = {}
    hit_by_key: dict[tuple[str, int], SearchHit] = {}
    for ranking in (dense_hits, keyword_hits):
        for rank, hit in enumerate(ranking, start=1):
            key = _chunk_key(hit)
            # Dense hits come first so their similarity score is the one we keep
            hit_by_key.setdefault(key, hit)
            scores[key] = scores.get(key, 0.0) + 1.0 / (_RRF_K + rank)

    ranked_keys = sorted(scores, key=lambda key: scores[key], reverse=True)
    return [hit_by_key[key] for key in ranked_keys[:limit]]


class VectorRetriever:
    """Finds the chunks a caller is allowed to see that best match a question."""

    def __init__(
        self,
        embedding_provider: EmbeddingProvider,
        vector_store: QdrantStore,
        top_k: int = 5,
        min_similarity_score: float = 0.25,
        use_hybrid_search: bool = False,
        candidate_k: int = 15,
        reranker: Reranker | None = None,
        rerank_top_k: int = 5,
        observability: ObservabilityManager | None = None,
    ) -> None:
        self.embedding_provider = embedding_provider
        self.vector_store = vector_store
        self.top_k = top_k
        self.min_similarity_score = min_similarity_score
        self.use_hybrid_search = use_hybrid_search
        self.candidate_k = max(candidate_k, top_k)
        self.reranker = reranker
        self.rerank_top_k = rerank_top_k
        self.observability = observability or ObservabilityManager.disabled()

    async def retrieve(
        self,
        question: str,
        role: str,
        match_roles: list[str] | None = None,
        pre_rerank_out: list[SearchHit] | None = None,
    ) -> list[SearchHit]:
        """Return the best authorized chunks for a question.

        If pre_rerank_out is given, the candidates considered before reranking
        are appended to it.
        """
        with self.observability.start_span(
            "rag.retrieve",
            {
                "retrieval.mode": "hybrid_rrf" if self.use_hybrid_search else "dense",
                "retrieval.role": role,
                "retrieval.acl_roles": match_roles or ([role] if role == "admin" else []),
                "input.value": question,
            },
        ) as span:
            query_vector = self.embedding_provider.embed_query(question)
            needs_candidates = self.use_hybrid_search or self.reranker
            dense_hits = await self.vector_store.search(
                query_vector=query_vector,
                top_k=self.candidate_k if needs_candidates else self.top_k,
                role=role,
                match_roles=match_roles,
            )
            set_span_attributes(span, {"retrieval.dense_candidates": len(dense_hits)})

            if self.use_hybrid_search:
                candidates = await self._hybrid_candidates(
                    span, question, dense_hits, role, match_roles
                )
                if not candidates:
                    set_span_attributes(span, {"retrieval.returned_chunks": 0})
                    return []
            else:
                candidates = [h for h in dense_hits if h.score >= self.min_similarity_score]

            if pre_rerank_out is not None:
                pre_rerank_out.extend(candidates)

            hits = self._rerank(question, candidates)
            set_span_attributes(
                span,
                {
                    "retrieval.returned_chunks": len(hits),
                    "retrieval.top_sources": [h.filename for h in hits],
                },
            )
            if self.use_hybrid_search:
                set_span_attributes(
                    span, {"output.value": [f"{h.filename}:{h.score}" for h in hits]}
                )
            return hits

    async def _hybrid_candidates(
        self,
        span: Any,
        question: str,
        dense_hits: list[SearchHit],
        role: str,
        match_roles: list[str] | None,
    ) -> list[SearchHit]:
        """Fuse dense hits with BM25 hits, or return nothing if neither looks relevant."""
        authorized_chunks = await self.vector_store.scroll_chunks_for_roles(
            role=role,
            match_roles=match_roles,
        )
        bm25_results = _bm25_rank(question, authorized_chunks, top_k=self.candidate_k)

        best_dense = dense_hits[0].score if dense_hits else 0.0
        best_term_count = max((matched for _, _, matched in bm25_results), default=0)
        # A single shared keyword is not enough evidence to justify an LLM call
        unrelated = best_dense < self.min_similarity_score and best_term_count < 2
        set_span_attributes(
            span,
            {
                "retrieval.bm25_hits": len(bm25_results),
                "retrieval.best_dense_score": round(best_dense, 4),
                "retrieval.short_circuited": unrelated,
            },
        )
        if unrelated:
            return []

        keyword_hits = [hit for hit, _, _ in bm25_results]
        candidates = _fuse_rankings(dense_hits, keyword_hits, self.candidate_k)
        set_span_attributes(span, {"retrieval.fused_candidates": len(candidates)})
        return candidates

    def _rerank(self, question: str, candidates: list[SearchHit]) -> list[SearchHit]:
        if self.reranker is None:
            return candidates[: self.top_k]

        with self.observability.start_span(
            "rag.rerank",
            {"rerank.candidates_in": len(candidates), "rerank.top_k": self.rerank_top_k},
        ) as span:
            hits = self.reranker.rerank(question, candidates, top_k=self.rerank_top_k)
            set_span_attributes(
                span,
                {
                    "rerank.returned_k": len(hits),
                    "rerank.top_score": hits[0].score if hits else 0.0,
                },
            )
            return hits

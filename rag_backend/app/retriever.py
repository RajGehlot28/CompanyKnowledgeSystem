"""Hybrid vector + BM25 (RRF) retriever with ACL pre-filtering and Cross-Encoder reranking (V3)."""

from collections import Counter
import math
import re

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
    """Tokenize preserving policy codes, dollar figures, hex colors, and numbers."""
    raw = _TOKEN_RE.findall(text.lower())
    return [tok for tok in raw if tok not in _STOPWORDS and (len(tok) > 1 or tok.isdigit())]


def _bm25_rank(
    query: str,
    chunks: list[SearchHit],
    top_k: int,
    k1: float = 1.5,
    b: float = 0.75,
) -> list[tuple[SearchHit, float, int]]:
    """Return top_k (hit, bm25_score, matched_unique_query_terms) ranked by BM25Okapi."""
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


class VectorRetriever:
    """Retrieves authorized chunks using dense vector search, optional BM25 RRF fusion, and reranking."""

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
        """Return authorized, optionally hybrid-fused and reranked chunks."""
        mode = "hybrid_rrf" if self.use_hybrid_search else "dense"
        with self.observability.start_span(
            "rag.retrieve",
            {
                "retrieval.mode": mode,
                "retrieval.role": role,
                "retrieval.acl_roles": match_roles or ([role] if role == "admin" else []),
                "input.value": question,
            },
            observation_type="span",
        ) as span:
            # step-1: embed query and run ACL pre-filtered dense vector search
            query_vector = self.embedding_provider.embed_query(question)
            dense_limit = self.candidate_k if (self.use_hybrid_search or self.reranker) else self.top_k
            dense_hits = await self.vector_store.search(
                query_vector=query_vector,
                top_k=dense_limit,
                role=role,
                match_roles=match_roles,
            )

            # V2 pure-vector mode (also used when hybrid search is disabled)
            if not self.use_hybrid_search:
                filtered = [hit for hit in dense_hits if hit.score >= self.min_similarity_score]
                if pre_rerank_out is not None:
                    pre_rerank_out.extend(filtered)
                if self.reranker is not None:
                    with self.observability.start_span(
                        "rag.rerank",
                        {"rerank.candidates_in": len(filtered), "rerank.top_k": self.rerank_top_k},
                    ) as rspan:
                        reranked = self.reranker.rerank(question, filtered, top_k=self.rerank_top_k)
                        set_span_attributes(
                            rspan,
                            {
                                "rerank.returned_k": len(reranked),
                                "rerank.top_score": reranked[0].score if reranked else 0.0,
                            },
                        )
                    final_hits = reranked
                else:
                    final_hits = filtered[: self.top_k]
                set_span_attributes(
                    span,
                    {
                        "retrieval.dense_candidates": len(dense_hits),
                        "retrieval.returned_chunks": len(final_hits),
                        "retrieval.top_sources": [h.filename for h in final_hits],
                    },
                )
                return final_hits

            # step-2: run ACL pre-filtered BM25 keyword retrieval over authorized chunks only
            authorized_chunks = await self.vector_store.scroll_chunks_for_roles(
                role=role,
                match_roles=match_roles,
            )
            bm25_results = _bm25_rank(question, authorized_chunks, top_k=self.candidate_k)

            # Short-circuit completely unrelated queries so unanswerable/blocked stay 0 LLM calls
            best_dense = dense_hits[0].score if dense_hits else 0.0
            best_bm25_terms = max((matched for _, _, matched in bm25_results), default=0)
            if best_dense < self.min_similarity_score and best_bm25_terms < 2:
                set_span_attributes(
                    span,
                    {
                        "retrieval.dense_candidates": len(dense_hits),
                        "retrieval.bm25_hits": len(bm25_results),
                        "retrieval.best_dense_score": round(best_dense, 4),
                        "retrieval.short_circuited": True,
                        "retrieval.returned_chunks": 0,
                    },
                )
                return []

            # step-3: Reciprocal Rank Fusion (RRF) combining dense and BM25 rankings
            rrf_scores: dict[tuple[str, int], float] = {}
            hit_by_key: dict[tuple[str, int], SearchHit] = {}

            for rank, hit in enumerate(dense_hits, start=1):
                key = _chunk_key(hit)
                hit_by_key[key] = hit
                rrf_scores[key] = rrf_scores.get(key, 0.0) + (1.0 / (_RRF_K + rank))

            for rank, (hit, _, _) in enumerate(bm25_results, start=1):
                key = _chunk_key(hit)
                if key not in hit_by_key:
                    hit_by_key[key] = hit
                rrf_scores[key] = rrf_scores.get(key, 0.0) + (1.0 / (_RRF_K + rank))

            if not rrf_scores:
                set_span_attributes(span, {"retrieval.returned_chunks": 0})
                return []

            fused_keys = sorted(rrf_scores.keys(), key=lambda k: rrf_scores[k], reverse=True)
            candidates = [hit_by_key[key] for key in fused_keys[: self.candidate_k]]
            if pre_rerank_out is not None:
                pre_rerank_out.extend(candidates)

            # step-4: rerank top candidates down to the tightest high-signal top_k
            if self.reranker is not None:
                with self.observability.start_span(
                    "rag.rerank",
                    {"rerank.candidates_in": len(candidates), "rerank.top_k": self.rerank_top_k},
                ) as rspan:
                    final_hits = self.reranker.rerank(question, candidates, top_k=self.rerank_top_k)
                    set_span_attributes(
                        rspan,
                        {
                            "rerank.returned_k": len(final_hits),
                            "rerank.top_score": final_hits[0].score if final_hits else 0.0,
                        },
                    )
            else:
                final_hits = candidates[: self.top_k]

            set_span_attributes(
                span,
                {
                    "retrieval.dense_candidates": len(dense_hits),
                    "retrieval.bm25_hits": len(bm25_results),
                    "retrieval.fused_candidates": len(candidates),
                    "retrieval.best_dense_score": round(best_dense, 4),
                    "retrieval.short_circuited": False,
                    "retrieval.returned_chunks": len(final_hits),
                    "retrieval.top_sources": [h.filename for h in final_hits],
                    "output.value": [f"{h.filename}:{h.score}" for h in final_hits],
                },
            )
            return final_hits

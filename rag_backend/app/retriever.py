"""Dense and BM25 retrieval with ACL filtering, rank fusion and optional reranking."""

from collections import Counter
from dataclasses import replace
import math
import re
from typing import Any

from app.embedding_service import EmbeddingProvider
from app.logger import get_logger
from app.observability import ObservabilityManager, set_span_attributes
from app.qdrant_store import QdrantStore, SearchHit
from app.query_text import normalize_question, strip_company_name, swap_abbreviations
from app.reranker import Reranker

logger = get_logger(__name__)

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


def _search_variants(question: str) -> list[str]:
    """Return the query to search with, plus its other spelling if it has one."""
    question = normalize_question(question)
    query = strip_company_name(question)
    if not tokenize_for_bm25(query):
        query = question
    swapped = swap_abbreviations(query)
    return [query] if swapped.lower() == query.lower() else [query, swapped]


def _fuse_rankings(rankings: list[list[SearchHit]], limit: int) -> list[SearchHit]:
    """Combine rankings with Reciprocal Rank Fusion."""
    scores: dict[tuple[str, int], float] = {}
    hit_by_key: dict[tuple[str, int], SearchHit] = {}
    for ranking in rankings:
        for rank, hit in enumerate(ranking, start=1):
            key = _chunk_key(hit)
            hit_by_key.setdefault(key, hit)
            scores[key] = scores.get(key, 0.0) + 1.0 / (_RRF_K + rank)

    # Chunk identity breaks ties so the same question always gets the same order
    ranked_keys = sorted(scores, key=lambda key: (-scores[key], key))
    return [hit_by_key[key] for key in ranked_keys[:limit]]


def _merge_by_best_rank(rankings: list[list[SearchHit]]) -> list[SearchHit]:
    """Merge rerank results of the same candidates, ordering each by its best position."""
    if len(rankings) == 1:
        return rankings[0]
    best: dict[tuple[str, int], tuple[int, float, SearchHit]] = {}
    for ranking in rankings:
        for rank, hit in enumerate(ranking):
            key = _chunk_key(hit)
            entry = (rank, -hit.score, hit)
            if key not in best or entry[:2] < best[key][:2]:
                best[key] = entry
    return [best[key][2] for key in sorted(best, key=lambda key: (*best[key][:2], key))]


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
        rerank_keep_fused: int = 0,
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
        self.rerank_keep_fused = rerank_keep_fused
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
            queries = _search_variants(question)
            needs_candidates = self.use_hybrid_search or self.reranker
            dense_rankings = [
                await self.vector_store.search(
                    query_vector=self.embedding_provider.embed_query(query),
                    top_k=self.candidate_k if needs_candidates else self.top_k,
                    role=role,
                    match_roles=match_roles,
                )
                for query in queries
            ]
            set_span_attributes(
                span,
                {
                    "retrieval.queries": queries,
                    "retrieval.dense_candidates": sum(len(hits) for hits in dense_rankings),
                },
            )

            if self.use_hybrid_search:
                candidates = await self._hybrid_candidates(
                    span, queries, dense_rankings, role, match_roles
                )
                if not candidates:
                    set_span_attributes(span, {"retrieval.returned_chunks": 0})
                    return []
            else:
                fused = _fuse_rankings(dense_rankings, self.candidate_k)
                candidates = [h for h in fused if h.score >= self.min_similarity_score]

            if pre_rerank_out is not None:
                pre_rerank_out.extend(candidates)

            hits = self._rerank(queries, candidates)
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
        queries: list[str],
        dense_rankings: list[list[SearchHit]],
        role: str,
        match_roles: list[str] | None,
    ) -> list[SearchHit]:
        """Fuse dense hits with BM25 hits, or return nothing if neither looks relevant."""
        authorized_chunks = await self.vector_store.scroll_chunks_for_roles(
            role=role,
            match_roles=match_roles,
        )
        bm25_rankings = [
            _bm25_rank(query, authorized_chunks, top_k=self.candidate_k) for query in queries
        ]

        best_dense = max((hits[0].score for hits in dense_rankings if hits), default=0.0)
        # Count matches on the query as asked: spelling out "VP" turns one term into two
        best_term_count = max((matched for _, _, matched in bm25_rankings[0]), default=0)
        # A single shared keyword is not enough evidence to justify an LLM call
        unrelated = best_dense < self.min_similarity_score and best_term_count < 2
        set_span_attributes(
            span,
            {
                "retrieval.bm25_hits": sum(len(ranking) for ranking in bm25_rankings),
                "retrieval.best_dense_score": round(best_dense, 4),
                "retrieval.short_circuited": unrelated,
            },
        )
        if unrelated:
            return []

        keyword_rankings = [[hit for hit, _, _ in ranking] for ranking in bm25_rankings]
        # Dense hits come first so their similarity score is the one we keep
        candidates = _fuse_rankings([*dense_rankings, *keyword_rankings], self.candidate_k)
        set_span_attributes(span, {"retrieval.fused_candidates": len(candidates)})
        return candidates

    def _rerank(self, queries: list[str], candidates: list[SearchHit]) -> list[SearchHit]:
        if self.reranker is None:
            return candidates[: self.top_k]

        with self.observability.start_span(
            "rag.rerank",
            {"rerank.candidates_in": len(candidates), "rerank.top_k": self.rerank_top_k},
        ) as span:
            rankings = [
                self.reranker.rerank(query, candidates, top_k=len(candidates)) for query in queries
            ]
            hits, outcomes = self._select(candidates, _merge_by_best_rank(rankings))
            for line in outcomes:
                logger.debug("rerank %s", line)
            set_span_attributes(
                span,
                {
                    "rerank.returned_k": len(hits),
                    "rerank.top_score": hits[0].score if hits else 0.0,
                    "rerank.chunks": outcomes,
                },
            )
            return hits

    def _select(
        self,
        candidates: list[SearchHit],
        ranked: list[SearchHit],
    ) -> tuple[list[SearchHit], list[str]]:
        """Pick the final chunks and describe what happened to every candidate.

        The top search hits are always kept. The reranker reads "VP" and "Vice
        President" as different things and can bury the chunk that has the answer.
        """
        selected = ranked[: self.rerank_top_k]
        selected_keys = {_chunk_key(hit) for hit in selected}
        by_key = {_chunk_key(hit): hit for hit in ranked}
        for hit in candidates[: self.rerank_keep_fused]:
            key = _chunk_key(hit)
            if key not in selected_keys:
                selected_keys.add(key)
                selected.append(by_key.get(key) or replace(hit, score=0.0))

        outcomes: list[str] = []
        for fused_rank, hit in enumerate(candidates, start=1):
            key = _chunk_key(hit)
            if key in selected_keys:
                outcome = "kept"
            elif key in by_key:
                outcome = "dropped:rerank_top_k"
            else:
                outcome = "dropped:rerank_min_score"
            score = by_key[key].score if key in by_key else "n/a"
            outcomes.append(
                f"{hit.filename}#{hit.chunk_index} fused_rank={fused_rank} score={score} {outcome}"
            )
        return selected, outcomes

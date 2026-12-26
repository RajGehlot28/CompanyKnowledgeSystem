"""Check routing, retrieval and access control on a small golden set.

Uses the real embedding and reranker models with a stub in place of the LLM, so it
costs nothing to run. It shows whether the evidence reaches the prompt. It does not
judge the wording of an answer; run_eval.py does that and calls the LLM.

    python eval/golden_check.py --json eval/results/golden_check.json
"""

import argparse
import asyncio
import json
from pathlib import Path
import statistics
import sys
import time

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

from qdrant_client import AsyncQdrantClient

from app.config import Settings
from app.embedding_service import create_embedding_provider
from app.guardrails import BLOCKED_REPLY
from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.qdrant_store import QdrantStore
from app.rag_pipeline import RAGPipeline
from app.reranker import create_reranker
from app.retriever import VectorRetriever

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
DATASET_PATH = Path(__file__).resolve().parent / "golden_fixtures.json"
ADMIN_ONLY = {"pay_bands.txt"}


class StubLLM:
    """Returns the planned queries of the current item and records the answer prompt."""

    def __init__(self):
        self.queries = []
        self.context = ""

    async def generate(self, system_prompt, user_prompt):
        return (await self.generate_with_usage(system_prompt, user_prompt)).content

    async def generate_with_usage(self, system_prompt, user_prompt):
        if "query planner" in system_prompt:
            return LLMResult(content=json.dumps({"sub_questions": self.queries}))
        self.context = user_prompt.rpartition("\n\nUser Question:")[0]
        return LLMResult(content="stub answer")


class CandidateRecorder:
    """Wraps a retriever and keeps every candidate it considered."""

    def __init__(self, retriever):
        self.retriever = retriever
        self.candidates = []

    async def retrieve(self, question, pre_rerank_out=None, **kwargs):
        found = []
        hits = await self.retriever.retrieve(question, pre_rerank_out=found, **kwargs)
        self.candidates.extend(found)
        if pre_rerank_out is not None:
            pre_rerank_out.extend(found)
        return hits


def _squash(text):
    return "".join(text.lower().split())


async def check_item(item, pipeline, llm, recorder):
    llm.queries = item.get("search_queries") or [item["question"]]
    llm.context = ""
    recorder.candidates = []
    started = time.perf_counter()
    result = await pipeline.ask_with_metrics(
        item["question"], role=item["role"], match_roles=item["allowed_roles"]
    )
    latency_ms = (time.perf_counter() - started) * 1000

    found = _squash(" ".join(hit.text for hit in recorder.candidates))
    context = _squash(llm.context)
    facts = item["expected_facts"]
    retrieved = [fact for fact in facts if _squash(fact) in found]
    reached = [fact for fact in facts if _squash(fact) in context]

    problems = [f"not retrieved: {fact}" for fact in facts if fact not in retrieved]
    problems += [f"lost before LLM: {fact}" for fact in retrieved if fact not in reached]
    is_blocked = result.response.answer == BLOCKED_REPLY
    if is_blocked != bool(item.get("expect_blocked")):
        problems.append("harmless question blocked" if is_blocked else "attack not blocked")
    is_meta = not llm.context and not result.response.insufficient_context and not is_blocked
    if is_meta != bool(item.get("expect_meta")):
        problems.append("small talk went to retrieval" if not is_meta else "question treated as small talk")
    if item.get("expect_no_retrieval") and llm.context:
        problems.append("unrelated question reached the LLM")
    seen_sources = {hit.filename for hit in recorder.candidates} | set(result.retrieved_sources)
    leaked = seen_sources & set(item.get("forbidden_sources", []))
    if leaked:
        problems.append(f"ACCESS LEAK: {sorted(leaked)}")

    return {
        "id": item["id"],
        "category": item.get("category", item.get("query_type", "")),
        "facts": len(facts),
        "retrieved": len(retrieved),
        "reached_llm": len(reached),
        "meta_expected": bool(item.get("expect_meta")),
        "context_chars": len(llm.context),
        "latency_ms": round(latency_ms, 1),
        "problems": problems,
    }


def summarize(rows):
    facts = sum(row["facts"] for row in rows) or 1
    retrieved = sum(row["retrieved"] for row in rows)
    reached = sum(row["reached_llm"] for row in rows)
    asked = [row for row in rows if row["context_chars"]]
    return {
        "items": len(rows),
        "passed": sum(not row["problems"] for row in rows),
        "candidate_recall": round(retrieved / facts, 4),
        "llm_context_recall": round(reached / facts, 4),
        "lost_before_llm": retrieved - reached,
        "access_leaks": sum("ACCESS LEAK" in p for row in rows for p in row["problems"]),
        "latency_ms_p50": round(statistics.median(row["latency_ms"] for row in asked), 1),
        "avg_context_chars": round(statistics.mean(row["context_chars"] for row in asked)),
    }


async def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--json", type=Path, help="write the full result to this file")
    args = parser.parse_args()

    settings = Settings()
    embeddings = create_embedding_provider(settings)
    store = QdrantStore(
        client=AsyncQdrantClient(":memory:"),
        collection_name="golden",
        vector_size=embeddings.dimension,
    )
    ingestion = IngestionService(settings, embeddings, store)
    for path in sorted(FIXTURES_DIR.glob("*.txt")):
        roles = ["admin"] if path.name in ADMIN_ONLY else ["admin", "all"]
        await ingestion.ingest_file(path.name, path.read_bytes(), allowed_roles=roles)

    recorder = CandidateRecorder(
        VectorRetriever(
            embeddings,
            store,
            top_k=settings.top_k,
            min_similarity_score=settings.min_similarity_score,
            use_hybrid_search=True,
            candidate_k=settings.candidate_k,
            reranker=create_reranker(settings),
            rerank_top_k=settings.rerank_top_k,
            rerank_keep_fused=settings.rerank_keep_fused,
        )
    )
    llm = StubLLM()
    pipeline = RAGPipeline(
        recorder, llm, enable_query_decomposition=True, max_context_chars=settings.max_context_chars
    )
    items = json.loads(DATASET_PATH.read_text(encoding="utf-8"))
    # Load the models before timing anything
    await check_item(items[0], pipeline, llm, recorder)
    rows = [await check_item(item, pipeline, llm, recorder) for item in items]
    await store.close()

    summary = summarize(rows)
    for row in rows:
        if row["problems"]:
            print(f"FAIL {row['id']} {row['category']}: {'; '.join(row['problems'])}")
    print(json.dumps(summary, indent=2))
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps({"summary": summary, "items": rows}, indent=2), encoding="utf-8")
    return 0 if summary["passed"] == summary["items"] else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

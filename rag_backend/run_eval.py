"""Standalone CLI script to run golden dataset accuracy and token usage (in millions) evaluation.

Results are saved atomically to rag_backend/eval/results/<run_id>.json so the
admin review UI (/eval.html) can load the exact same file for human remarking.

Usage:
    cd rag_backend
    python run_eval.py --run-id before_v3_hybrid_rerank_decomp
    python run_eval.py --run-id after_v3_hybrid_rerank_decomp
    python run_eval.py --run-id before_v3_hybrid_rerank_decomp --limit 3
    python run_eval.py --compare before_v3_hybrid_rerank_decomp after_v3_hybrid_rerank_decomp
"""

import argparse
import asyncio
import sys

from app.config import load_settings
from app.embedding_service import create_embedding_provider
from app.eval_service import DEFAULT_RESULTS_DIR, EvalService, sanitize_run_id
from app.exceptions import AppError
from app.llm_service import create_llm_provider
from app.logger import configure_logging
from app.observability import ObservabilityManager
from app.qdrant_store import QdrantStore
from app.rag_pipeline import RAGPipeline
from app.reranker import create_reranker
from app.retriever import VectorRetriever

DEFAULT_RUN_ID = "after_v3_hybrid_rerank_decomp"


def _fmt_pct(value: float | None) -> str:
    return "—" if value is None else f"{value}%"


def _print_summary(run_id: str, summary: dict) -> None:
    print(f"\n=== Evaluation Summary: {run_id} ===")
    print(f"Results file           : {DEFAULT_RESULTS_DIR / f'{run_id}.json'}")
    print(f"Evaluated              : {summary['evaluated_count']} / {summary['total_items']}")
    print(
        f"LLM strict accuracy    : {_fmt_pct(summary['llm_strict_accuracy_pct'])} "
        f"(weighted: {_fmt_pct(summary['llm_weighted_score_pct'])})"
    )
    print(
        f"Effective accuracy     : {_fmt_pct(summary['effective_strict_accuracy_pct'])} "
        f"(human reviewed: {summary['human_reviewed_count']})"
    )
    print(
        f"ACL leakage (blocked)  : {summary['acl_leak_count']} / {summary['acl_checked_count']}"
    )
    print(
        f"Recall@K / MRR         : {_fmt_pct(summary['recall_at_k_pct'])} / "
        f"{summary['mrr'] if summary['mrr'] is not None else '—'}"
    )
    print(
        f"RAG tokens (raw)       : total={summary['rag_total_tokens']} "
        f"(in={summary['rag_prompt_tokens']}, out={summary['rag_completion_tokens']}, "
        f"avg={summary['avg_rag_tokens_per_query']}/query, calls={summary['rag_llm_calls']})"
    )
    print(
        f"RAG tokens (millions)  : total={summary['rag_total_tokens_m']:.6f}M "
        f"(in={summary['rag_prompt_tokens_m']:.6f}M, out={summary['rag_completion_tokens_m']:.6f}M, "
        f"avg={summary['avg_rag_tokens_m_per_query']:.6f}M/query)"
    )
    print(
        f"Judge tokens           : {summary['judge_total_tokens']} "
        f"({summary['judge_total_tokens_m']:.6f}M) — tracked separately"
    )
    print(
        f"Latency p50 / p95      : {summary['latency_p50_ms']}ms / {summary['latency_p95_ms']}ms"
    )
    bt = summary.get("by_type", {})
    for qtype in ("single", "compound", "blocked", "unanswerable"):
        info = bt.get(qtype)
        if not info:
            continue
        print(
            f"  - {qtype:<12}: {_fmt_pct(info['effective_strict_pct'])} "
            f"({info['evaluated']}/{info['total']}) | avg {info['avg_rag_tokens']} tok | "
            f"{info['rag_tokens_m_sum']:.6f}M"
        )


def _print_comparison(service: EvalService, before_id: str, after_id: str) -> None:
    comp = service.compare_runs(before_id, after_id)
    b = comp["before"]
    a = comp["after"]
    d = comp["delta"]

    print(f"\n=== Before vs After: {comp['before_run_id']} -> {comp['after_run_id']} ===")
    print(
        f"Effective strict acc   : {_fmt_pct(b['effective_strict_accuracy_pct'])} -> "
        f"{_fmt_pct(a['effective_strict_accuracy_pct'])}"
    )
    print(
        f"Recall@K / MRR         : {_fmt_pct(b['recall_at_k_pct'])} ({b['mrr']}) -> "
        f"{_fmt_pct(a['recall_at_k_pct'])} ({a['mrr']})"
    )
    print(
        f"ACL leakage            : {b['acl_leak_count']}/{b['acl_checked_count']} -> "
        f"{a['acl_leak_count']}/{a['acl_checked_count']}"
    )
    print(
        f"Total RAG tokens (M)   : {b['rag_total_tokens_m']:.6f}M -> {a['rag_total_tokens_m']:.6f}M "
        f"(change: {_fmt_pct(d['rag_total_tokens_change_pct'])})"
    )
    print(
        f"Input / Output (M)     : in={b['rag_prompt_tokens_m']:.6f}M, out={b['rag_completion_tokens_m']:.6f}M "
        f"-> in={a['rag_prompt_tokens_m']:.6f}M, out={a['rag_completion_tokens_m']:.6f}M"
    )
    print(
        f"Avg RAG tokens/query   : {b['avg_rag_tokens_per_query']} -> {a['avg_rag_tokens_per_query']} "
        f"(change: {_fmt_pct(d['avg_rag_tokens_change_pct'])})"
    )
    print(
        f"Latency p50 / p95      : {b['latency_p50_ms']}/{b['latency_p95_ms']}ms -> "
        f"{a['latency_p50_ms']}/{a['latency_p95_ms']}ms"
    )


async def _run_evaluation(args: argparse.Namespace) -> int:
    settings = load_settings()
    configure_logging(level=settings.log_level, secrets=settings._secrets)

    service = EvalService()
    run_id = sanitize_run_id(args.run_id)
    run_data = service.get_run(run_id)

    targets = [
        item for item in run_data["items"] if args.rerun_all or item["result"] is None
    ]
    if args.limit is not None:
        targets = targets[: max(0, args.limit)]

    if not targets:
        print(f"No pending items left in run '{run_id}'.")
        _print_summary(run_id, run_data["summary"])
        return 0

    print(
        f"Starting run '{run_id}' -> {len(targets)} item(s) | "
        f"model={settings.llm_model} | judge={settings.eval_judge_model} | "
        f"delay={args.delay}s"
    )
    print(f"Saving incrementally to: {DEFAULT_RESULTS_DIR / f'{run_id}.json'}")

    embeddings = create_embedding_provider(settings)
    observability = ObservabilityManager.from_settings(settings)
    store = QdrantStore.from_settings(settings)
    try:
        reranker = create_reranker(settings)
        retriever = VectorRetriever(
            embedding_provider=embeddings,
            vector_store=store,
            top_k=settings.top_k,
            min_similarity_score=settings.min_similarity_score,
            use_hybrid_search=settings.use_hybrid_search,
            candidate_k=settings.candidate_k,
            reranker=reranker,
            rerank_top_k=settings.rerank_top_k,
            rerank_keep_fused=settings.rerank_keep_fused,
            observability=observability,
        )
        rag_llm = create_llm_provider(settings)
        judge_llm = create_llm_provider(settings, model_override=settings.eval_judge_model)
        pipeline = RAGPipeline(
            retriever=retriever,
            llm_provider=rag_llm,
            enable_query_decomposition=settings.enable_query_decomposition,
            max_sub_questions=settings.max_sub_questions,
            observability=observability,
            model_name=settings.llm_model,
            provider_name=settings.llm_provider,
            capture_rag_context=settings.capture_rag_context,
            max_context_chars=settings.max_context_chars,
            injection_guard=settings.injection_guard,
            private_values=settings.private_values,
        )

        latest_summary = run_data["summary"]
        for idx, item in enumerate(targets, start=1):
            item_id = item["id"]
            outcome = await service.run_item(
                run_id=run_id,
                item_id=item_id,
                pipeline=pipeline,
                judge_llm=judge_llm,
            )
            res = outcome["result"]
            latest_summary = outcome["summary"]
            hit_label = (
                "Hit"
                if res["source_hit"] is True
                else "Miss"
                if res["source_hit"] is False
                else "N/A"
            )
            leak_flag = " [ACL LEAK!]" if res["acl_leaked"] else ""
            print(
                f"[{idx}/{len(targets)}] {item_id} ({item['query_type']}) -> "
                f"LLM={res['llm_score']} | RAG={res['total_tokens']} tok "
                f"({res['total_tokens_m']:.6f}M, {res['llm_calls']} call) | "
                f"Judge={res['judge_total_tokens']} tok | "
                f"Hit={hit_label} | {res['latency_ms']}ms{leak_flag}"
            )
            if idx < len(targets) and args.delay > 0:
                await asyncio.sleep(args.delay)

        _print_summary(run_id, latest_summary)
        return 0
    finally:
        observability.flush()
        observability.shutdown()
        await store.close()


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run golden dataset evaluation against the RAG pipeline."
    )
    parser.add_argument(
        "--run-id",
        default=DEFAULT_RUN_ID,
        help="Filename stem inside rag_backend/eval/results/ (default: %(default)s)",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=4.0,
        help="Seconds to pause between items for rate limits (default: 4.0).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Optional cap on number of items to execute in this invocation.",
    )
    parser.add_argument(
        "--rerun-all",
        action="store_true",
        help="Re-run all items instead of skipping already-evaluated ones.",
    )
    parser.add_argument(
        "--compare",
        nargs=2,
        metavar=("BEFORE_RUN_ID", "AFTER_RUN_ID"),
        default=None,
        help="Compare two saved result JSON files without calling the LLM.",
    )
    return parser.parse_args()


def main() -> int:
    args = _parse_args()
    try:
        if args.compare:
            _print_comparison(EvalService(), args.compare[0], args.compare[1])
            return 0
        return asyncio.run(_run_evaluation(args))
    except AppError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nInterrupted. Progress up to the last completed item is saved.")
        return 130


if __name__ == "__main__":
    raise SystemExit(main())

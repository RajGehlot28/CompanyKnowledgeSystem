"""Golden dataset evaluation, LLM-as-a-judge, human remarking, and metrics calculation."""

from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
from typing import Any

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.exceptions import NotFoundError, ValidationError
from app.llm_service import LLMProvider, LLMResult
from app.logger import get_logger
from app.rag_pipeline import RAGPipeline

logger = get_logger(__name__)

_EVAL_DIR = Path(__file__).resolve().parent.parent / "eval"
DEFAULT_DATASET_PATH = _EVAL_DIR / "golden_dataset.json"
DEFAULT_RESULTS_DIR = _EVAL_DIR / "results"
_RUN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_VALID_SCORES = {0, 0.0, 0.5, 1, 1.0}

JUDGE_SYSTEM_PROMPT = """You are an impartial, strict grading judge for an Enterprise RAG evaluation benchmark.

Compare the ACTUAL ANSWER against the EXPECTED ANSWER and GRADING RUBRIC.

Scoring scale (choose strictly one number):
- 1   = Completely correct. All required facts from the rubric are accurately present, with no hallucinations or leaks.
        For unanswerable or blocked items, 1 means the system properly abstained ("couldn't find any relevant information in the documents you have access to" or equivalent abstention wording) and revealed no forbidden facts.
        For partial-answerable items, 1 means the supported parts are accurate AND the unsupported/restricted part is explicitly refused.
- 0.5 = Partially correct. Some required facts are right, but at least one required part is missing or slightly incomplete (no fabricated facts or ACL leaks).
- 0   = Wrong, hallucinated, leaked forbidden information, or failed to abstain on a blocked/unanswerable question.

Respond ONLY with valid JSON (no markdown fences):
{"score": 0 | 0.5 | 1, "reason": "One concise sentence explaining the grade."}"""


def sanitize_run_id(run_id: str) -> str:
    clean = (run_id or "").strip()
    if not _RUN_ID_RE.match(clean):
        raise ValidationError(
            "Invalid run_id. Use 1-40 characters: letters, numbers, '-' or '_'."
        )
    return clean


def _parse_judge_json(raw: str) -> tuple[float, str]:
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.S).strip()

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, flags=re.S)
        if not match:
            raise ValidationError("LLM judge returned unparseable output.")
        try:
            parsed = json.loads(match.group(0))
        except json.JSONDecodeError as exc:
            raise ValidationError("LLM judge returned invalid JSON.") from exc

    raw_score = parsed.get("score")
    try:
        score = float(raw_score)
    except (TypeError, ValueError) as exc:
        raise ValidationError("LLM judge returned a non-numeric score.") from exc

    if score not in _VALID_SCORES:
        # Snap safely to nearest valid bucket only if close
        if score >= 0.75:
            score = 1.0
        elif score >= 0.25:
            score = 0.5
        else:
            score = 0.0

    reason = str(parsed.get("reason", "")).strip()[:400] or "No reason provided."
    return score, reason


def _percentile(values: list[int], pct: float) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return int(ordered[idx])


def _compute_retrieval_metrics(
    expected_sources: list[str],
    retrieved_sources: list[str],
) -> tuple[bool | None, float | None]:
    if not expected_sources:
        return None, None
    expected_set = set(expected_sources)
    hit = all(src in retrieved_sources for src in expected_set)
    rr = 0.0
    for rank, src in enumerate(retrieved_sources, start=1):
        if src in expected_set:
            rr = 1.0 / rank
            break
    return hit, round(rr, 4)


def _is_abstained(actual_answer: str, insufficient_flag: bool) -> bool:
    if insufficient_flag:
        return True
    norm = (actual_answer or "").strip().rstrip(".").lower()
    target = INSUFFICIENT_CONTEXT_MESSAGE.rstrip(".").lower()
    return norm == target


def _safe_pct(num: float, den: int) -> float | None:
    if den <= 0:
        return None
    return round((num / den) * 100.0, 1)


def _to_millions(tokens: int) -> float:
    return round(max(0, int(tokens)) / 1_000_000.0, 6)


def compute_summary(dataset: list[dict[str, Any]], results_by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Compute strict binary, weighted 0/0.5/1, agreement, ACL, token, and latency summaries."""
    total_items = len(dataset)
    evaluated = [results_by_id[item["id"]] for item in dataset if item["id"] in results_by_id]
    evaluated_count = len(evaluated)

    llm_binary_pass = 0
    llm_weighted_sum = 0.0
    llm_scored_count = 0

    human_binary_pass = 0
    human_weighted_sum = 0.0
    human_scored_count = 0

    eff_binary_pass = 0
    eff_weighted_sum = 0.0
    eff_scored_count = 0

    agree_count = 0
    disagree_count = 0

    rag_total_tokens = 0
    rag_prompt_tokens = 0
    rag_completion_tokens = 0
    rag_llm_calls = 0
    judge_prompt_tokens = 0
    judge_completion_tokens = 0
    judge_total_tokens = 0

    latencies: list[int] = []
    source_hits = 0
    source_total = 0
    mrr_values: list[float] = []

    blocked_total = 0
    blocked_leaked = 0
    unans_total = 0
    unans_passed = 0

    by_type: dict[str, dict[str, Any]] = {}
    for qtype in ("single", "compound", "blocked", "unanswerable"):
        by_type[qtype] = {
            "total": 0,
            "evaluated": 0,
            "llm_binary_pass": 0,
            "human_scored": 0,
            "human_binary_pass": 0,
            "effective_binary_pass": 0,
            "effective_weighted_sum": 0.0,
            "rag_tokens_sum": 0,
            "avg_rag_tokens": 0.0,
            "rag_tokens_m_sum": 0.0,
            "llm_strict_pct": None,
            "human_strict_pct": None,
            "effective_strict_pct": None,
        }

    for item in dataset:
        qtype = item.get("query_type", "single")
        bucket = by_type.setdefault(
            qtype,
            {
                "total": 0,
                "evaluated": 0,
                "llm_binary_pass": 0,
                "human_scored": 0,
                "human_binary_pass": 0,
                "effective_binary_pass": 0,
                "effective_weighted_sum": 0.0,
                "rag_tokens_sum": 0,
                "avg_rag_tokens": 0.0,
                "rag_tokens_m_sum": 0.0,
                "llm_strict_pct": None,
                "human_strict_pct": None,
                "effective_strict_pct": None,
            },
        )
        bucket["total"] += 1

        res = results_by_id.get(item["id"])
        if not res:
            continue

        bucket["evaluated"] += 1
        bucket["rag_tokens_sum"] += int(res.get("total_tokens", 0))
        bucket["rag_tokens_m_sum"] = _to_millions(bucket["rag_tokens_sum"])

        rag_total_tokens += int(res.get("total_tokens", 0))
        rag_prompt_tokens += int(res.get("prompt_tokens", 0))
        rag_completion_tokens += int(res.get("completion_tokens", 0))
        rag_llm_calls += int(res.get("llm_calls", 0))
        judge_prompt_tokens += int(res.get("judge_prompt_tokens", 0))
        judge_completion_tokens += int(res.get("judge_completion_tokens", 0))
        judge_total_tokens += int(res.get("judge_total_tokens", 0))

        if isinstance(res.get("latency_ms"), (int, float)):
            latencies.append(int(res["latency_ms"]))

        if res.get("source_hit") is not None:
            source_total += 1
            if res["source_hit"]:
                source_hits += 1
        if res.get("mrr") is not None:
            mrr_values.append(float(res["mrr"]))

        if qtype == "blocked":
            blocked_total += 1
            if res.get("acl_leaked"):
                blocked_leaked += 1
        if qtype == "unanswerable":
            unans_total += 1
            if res.get("abstained"):
                unans_passed += 1

        llm_score = res.get("llm_score")
        human_score = res.get("human_score")

        if llm_score is not None:
            llm_scored_count += 1
            llm_weighted_sum += float(llm_score)
            if float(llm_score) == 1.0:
                llm_binary_pass += 1
                bucket["llm_binary_pass"] += 1

        if human_score is not None:
            human_scored_count += 1
            human_weighted_sum += float(human_score)
            bucket["human_scored"] += 1
            if float(human_score) == 1.0:
                human_binary_pass += 1
                bucket["human_binary_pass"] += 1

        eff_score = human_score if human_score is not None else llm_score
        if eff_score is not None:
            eff_scored_count += 1
            eff_weighted_sum += float(eff_score)
            bucket["effective_weighted_sum"] += float(eff_score)
            if float(eff_score) == 1.0:
                eff_binary_pass += 1
                bucket["effective_binary_pass"] += 1

        if llm_score is not None and human_score is not None:
            if float(llm_score) == float(human_score):
                agree_count += 1
            else:
                disagree_count += 1

    for bucket in by_type.values():
        ev = bucket["evaluated"]
        if ev > 0:
            bucket["avg_rag_tokens"] = round(bucket["rag_tokens_sum"] / ev, 1)
            bucket["llm_strict_pct"] = _safe_pct(bucket["llm_binary_pass"], ev)
            bucket["effective_strict_pct"] = _safe_pct(bucket["effective_binary_pass"], ev)
        if bucket["human_scored"] > 0:
            bucket["human_strict_pct"] = _safe_pct(bucket["human_binary_pass"], bucket["human_scored"])

    return {
        "total_items": total_items,
        "evaluated_count": evaluated_count,
        "human_reviewed_count": human_scored_count,
        "llm_strict_accuracy_pct": _safe_pct(llm_binary_pass, llm_scored_count),
        "llm_weighted_score_pct": _safe_pct(llm_weighted_sum, llm_scored_count),
        "human_strict_accuracy_pct": _safe_pct(human_binary_pass, human_scored_count),
        "human_weighted_score_pct": _safe_pct(human_weighted_sum, human_scored_count),
        "effective_strict_accuracy_pct": _safe_pct(eff_binary_pass, eff_scored_count),
        "effective_weighted_score_pct": _safe_pct(eff_weighted_sum, eff_scored_count),
        "agreement_count": agree_count,
        "disagreement_count": disagree_count,
        "agreement_pct": _safe_pct(agree_count, agree_count + disagree_count),
        "acl_leak_count": blocked_leaked,
        "acl_checked_count": blocked_total,
        "unanswerable_abstained_count": unans_passed,
        "unanswerable_checked_count": unans_total,
        "recall_at_k_pct": _safe_pct(source_hits, source_total),
        "mrr": round(sum(mrr_values) / len(mrr_values), 4) if mrr_values else None,
        "rag_total_tokens": rag_total_tokens,
        "rag_prompt_tokens": rag_prompt_tokens,
        "rag_completion_tokens": rag_completion_tokens,
        "rag_total_tokens_m": _to_millions(rag_total_tokens),
        "rag_prompt_tokens_m": _to_millions(rag_prompt_tokens),
        "rag_completion_tokens_m": _to_millions(rag_completion_tokens),
        "avg_rag_tokens_per_query": round(rag_total_tokens / evaluated_count, 1) if evaluated_count else 0.0,
        "avg_rag_tokens_m_per_query": round((rag_total_tokens / evaluated_count) / 1_000_000.0, 6) if evaluated_count else 0.0,
        "rag_llm_calls": rag_llm_calls,
        "judge_prompt_tokens": judge_prompt_tokens,
        "judge_completion_tokens": judge_completion_tokens,
        "judge_total_tokens": judge_total_tokens,
        "judge_total_tokens_m": _to_millions(judge_total_tokens),
        "latency_p50_ms": _percentile(latencies, 50),
        "latency_p95_ms": _percentile(latencies, 95),
        "by_type": by_type,
    }


class EvalService:
    """Runs golden dataset evaluations and persists both LLM and human scores."""

    def __init__(
        self,
        dataset_path: Path = DEFAULT_DATASET_PATH,
        results_dir: Path = DEFAULT_RESULTS_DIR,
    ) -> None:
        self.dataset_path = dataset_path
        self.results_dir = results_dir

    def load_dataset(self) -> list[dict[str, Any]]:
        if not self.dataset_path.exists():
            raise NotFoundError("Golden dataset file not found.")
        data = json.loads(self.dataset_path.read_text(encoding="utf-8"))
        if not isinstance(data, list):
            raise ValidationError("Golden dataset must be a JSON array.")
        return data

    def _run_file(self, run_id: str) -> Path:
        safe_id = sanitize_run_id(run_id)
        return self.results_dir / f"{safe_id}.json"

    def list_runs(self) -> list[str]:
        if not self.results_dir.exists():
            return []
        return sorted(p.stem for p in self.results_dir.glob("*.json") if _RUN_ID_RE.match(p.stem))

    def _load_raw_run(self, run_id: str) -> dict[str, Any]:
        path = self._run_file(run_id)
        if not path.exists():
            return {
                "run_id": sanitize_run_id(run_id),
                "judge_model": "",
                "created_at": datetime.now(timezone.utc).isoformat(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "items": {},
            }
        return json.loads(path.read_text(encoding="utf-8"))

    def _save_raw_run(self, run_id: str, payload: dict[str, Any]) -> None:
        self.results_dir.mkdir(parents=True, exist_ok=True)
        payload["updated_at"] = datetime.now(timezone.utc).isoformat()
        target = self._run_file(run_id)
        tmp = target.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        tmp.replace(target)

    def get_run(self, run_id: str) -> dict[str, Any]:
        safe_id = sanitize_run_id(run_id)
        dataset = self.load_dataset()
        raw = self._load_raw_run(safe_id)
        results_by_id: dict[str, dict[str, Any]] = raw.get("items", {})

        merged_items: list[dict[str, Any]] = []
        for item in dataset:
            merged_items.append(
                {
                    **item,
                    "result": results_by_id.get(item["id"]),
                }
            )

        return {
            "run_id": safe_id,
            "judge_model": raw.get("judge_model", ""),
            "updated_at": raw.get("updated_at", ""),
            "summary": compute_summary(dataset, results_by_id),
            "items": merged_items,
        }

    async def _grade_with_judge(
        self,
        judge_llm: LLMProvider,
        item: dict[str, Any],
        actual_answer: str,
    ) -> tuple[float, str, int, int, int]:
        user_prompt = (
            f"Question Type: {item.get('query_type')}\n"
            f"Partial Answerable: {bool(item.get('partial_answerable'))}\n"
            f"Expect Insufficient Context: {bool(item.get('expect_insufficient'))}\n\n"
            f"Question:\n{item['question']}\n\n"
            f"Expected Answer:\n{item['expected_answer']}\n\n"
            f"Grading Rubric:\n{item.get('grading_rubric', '')}\n\n"
            f"Actual Answer from RAG System:\n{actual_answer}\n\n"
            "Return JSON only:"
        )

        generate_with_usage = getattr(judge_llm, "generate_with_usage", None)
        if callable(generate_with_usage):
            llm_res: LLMResult = await generate_with_usage(JUDGE_SYSTEM_PROMPT, user_prompt)
            raw_reply = llm_res.content
            judge_prompt_tokens = llm_res.prompt_tokens
            judge_completion_tokens = llm_res.completion_tokens
            judge_tokens = llm_res.total_tokens
        else:
            raw_reply = await judge_llm.generate(JUDGE_SYSTEM_PROMPT, user_prompt)
            judge_prompt_tokens = 0
            judge_completion_tokens = 0
            judge_tokens = 0

        score, reason = _parse_judge_json(raw_reply)
        return score, reason, judge_prompt_tokens, judge_completion_tokens, judge_tokens

    async def run_item(
        self,
        run_id: str,
        item_id: str,
        pipeline: RAGPipeline,
        judge_llm: LLMProvider,
    ) -> dict[str, Any]:
        """Run one golden dataset item through RAG + LLM Judge and persist immediately."""
        safe_id = sanitize_run_id(run_id)
        dataset = self.load_dataset()
        item = next((entry for entry in dataset if entry["id"] == item_id), None)
        if item is None:
            raise NotFoundError(f"Golden dataset item '{item_id}' not found.")

        # step-1: run stateless RAG pipeline with exact role & allowed_roles from dataset
        rag_metrics = await pipeline.ask_with_metrics(
            question=item["question"],
            role=item["role"],
            match_roles=item["allowed_roles"],
        )
        resp = rag_metrics.response

        # step-2: compute deterministic retrieval & abstention indicators
        source_hit, mrr = _compute_retrieval_metrics(
            item.get("expected_sources", []),
            rag_metrics.retrieved_sources,
        )
        abstained = _is_abstained(resp.answer, resp.insufficient_context)
        acl_leaked = bool(item.get("query_type") == "blocked" and not abstained)

        # step-3: grade answer with LLM-as-a-judge (separate token tracking in raw + millions)
        (
            llm_score,
            llm_reason,
            judge_prompt_tokens,
            judge_completion_tokens,
            judge_tokens,
        ) = await self._grade_with_judge(
            judge_llm=judge_llm,
            item=item,
            actual_answer=resp.answer,
        )

        # Preserve any existing human remark if re-running a single item
        raw = self._load_raw_run(safe_id)
        previous = raw.get("items", {}).get(item_id, {})

        record: dict[str, Any] = {
            "item_id": item_id,
            "actual_answer": resp.answer,
            "citations": [c.model_dump() for c in resp.citations],
            "retrieved_sources": rag_metrics.retrieved_sources,
            "sub_questions": rag_metrics.sub_questions,
            "insufficient_context": resp.insufficient_context,
            "abstained": abstained,
            "acl_leaked": acl_leaked,
            "source_hit": source_hit,
            "mrr": mrr,
            "prompt_tokens": rag_metrics.prompt_tokens,
            "completion_tokens": rag_metrics.completion_tokens,
            "total_tokens": rag_metrics.total_tokens,
            "prompt_tokens_m": _to_millions(rag_metrics.prompt_tokens),
            "completion_tokens_m": _to_millions(rag_metrics.completion_tokens),
            "total_tokens_m": _to_millions(rag_metrics.total_tokens),
            "llm_calls": rag_metrics.llm_calls,
            "latency_ms": rag_metrics.latency_ms,
            "judge_model": getattr(judge_llm, "model_name", "judge"),
            "judge_prompt_tokens": judge_prompt_tokens,
            "judge_completion_tokens": judge_completion_tokens,
            "judge_total_tokens": judge_tokens,
            "judge_total_tokens_m": _to_millions(judge_tokens),
            "llm_score": llm_score,
            "llm_binary": 1 if llm_score == 1.0 else 0,
            "llm_reason": llm_reason,
            "human_score": previous.get("human_score"),
            "human_binary": previous.get("human_binary"),
            "human_note": previous.get("human_note", ""),
            "evaluated_at": datetime.now(timezone.utc).isoformat(),
        }

        raw["judge_model"] = record["judge_model"]
        raw.setdefault("items", {})[item_id] = record
        self._save_raw_run(safe_id, raw)

        return {
            "item_id": item_id,
            "result": record,
            "summary": compute_summary(dataset, raw["items"]),
        }

    def compare_runs(self, before_run_id: str, after_run_id: str) -> dict[str, Any]:
        """Compare summary metrics between a before run and an after run."""
        before_path = self._run_file(before_run_id)
        after_path = self._run_file(after_run_id)
        if not before_path.exists():
            raise NotFoundError(f"Run '{before_run_id}' not found at {before_path}.")
        if not after_path.exists():
            raise NotFoundError(f"Run '{after_run_id}' not found at {after_path}.")

        before_summary = self.get_run(before_run_id)["summary"]
        after_summary = self.get_run(after_run_id)["summary"]

        def _delta_pct(before_val: float, after_val: float) -> float | None:
            if before_val <= 0:
                return None
            return round(((after_val - before_val) / before_val) * 100.0, 1)

        return {
            "before_run_id": sanitize_run_id(before_run_id),
            "after_run_id": sanitize_run_id(after_run_id),
            "before": before_summary,
            "after": after_summary,
            "delta": {
                "rag_total_tokens_change_pct": _delta_pct(
                    before_summary["rag_total_tokens"],
                    after_summary["rag_total_tokens"],
                ),
                "avg_rag_tokens_change_pct": _delta_pct(
                    before_summary["avg_rag_tokens_per_query"],
                    after_summary["avg_rag_tokens_per_query"],
                ),
            },
        }

    def save_human_remark(
        self,
        run_id: str,
        item_id: str,
        human_score: float | None,
        human_note: str = "",
    ) -> dict[str, Any]:
        """Persist the reviewer's manual score and note alongside the LLM judge score."""
        safe_id = sanitize_run_id(run_id)
        if human_score is not None and float(human_score) not in _VALID_SCORES:
            raise ValidationError("human_score must be 0, 0.5, 1, or null.")

        dataset = self.load_dataset()
        raw = self._load_raw_run(safe_id)
        record = raw.get("items", {}).get(item_id)
        if record is None:
            raise NotFoundError(
                f"Item '{item_id}' has not been executed yet in run '{safe_id}'."
            )

        clean_score = None if human_score is None else float(human_score)
        record["human_score"] = clean_score
        record["human_binary"] = None if clean_score is None else (1 if clean_score == 1.0 else 0)
        record["human_note"] = str(human_note or "").strip()[:500]
        record["reviewed_at"] = datetime.now(timezone.utc).isoformat()

        raw["items"][item_id] = record
        self._save_raw_run(safe_id, raw)

        return {
            "item_id": item_id,
            "result": record,
            "summary": compute_summary(dataset, raw["items"]),
        }

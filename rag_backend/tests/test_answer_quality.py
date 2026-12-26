"""Regression tests for lost evidence, small-talk routing and context building."""

import asyncio
import io
import json

from docx import Document as DocxDocument
import pytest

from app.ingestion_service import IngestionService
from app.llm_service import LLMResult
from app.qdrant_store import SearchHit
from app.rag_pipeline import RAGPipeline, SYSTEM_PROMPT, _match_assistant_meta_reply
from app.retriever import VectorRetriever
from app.text_chunker import semantic_chunk_text
from app.text_extractor import extract_docx
from tests.conftest import make_memory_store


def make_hit(doc: str, index: int, text: str, score: float = 0.5) -> SearchHit:
    return SearchHit(
        document_id=doc,
        filename=f"{doc}.txt",
        department="general",
        chunk_index=index,
        page=None,
        text=text,
        score=score,
    )


class StubStore:
    def __init__(self, hits):
        self.hits = hits

    async def search(self, query_vector, top_k, role, match_roles=None):
        return self.hits[:top_k]

    async def scroll_chunks_for_roles(self, role, match_roles=None):
        return self.hits


class StubEmbeddings:
    dimension = 3

    def embed_query(self, text):
        return [1.0, 0.0, 0.0]


class WordReranker:
    """Scores a chunk by how many query words it contains, like a literal cross-encoder."""

    def __init__(self):
        self.queries = []

    def rerank(self, query, hits, top_k):
        self.queries.append(query)
        words = set(query.lower().split())
        order = sorted(hits, key=lambda h: -len(words & set(h.text.lower().split())))
        return order[:top_k]


class RecordingLLM:
    def __init__(self, plan=None):
        self.plan = plan
        self.calls = []

    async def generate(self, system_prompt, user_prompt):
        return (await self.generate_with_usage(system_prompt, user_prompt)).content

    async def generate_with_usage(self, system_prompt, user_prompt):
        self.calls.append((system_prompt, user_prompt))
        if "query planner" in system_prompt:
            return LLMResult(content=json.dumps({"sub_questions": self.plan or ["leave policy"]}))
        return LLMResult(content="An answer.")

    @property
    def answer_prompt(self):
        return next(user for system, user in self.calls if "query planner" not in system)


def make_retriever(hits, reranker=None, **kwargs):
    return VectorRetriever(
        StubEmbeddings(),
        StubStore(hits),
        use_hybrid_search=True,
        reranker=reranker or WordReranker(),
        **kwargs,
    )


SALARY = make_hit("bands", 1, "BASE SALARY\nVice President 220,000 255,000", 0.9)
TITLES = [make_hit(f"title{i}", 0, f"Acme Cloud Technologies document {i} VP salary index", 0.8) for i in range(8)]


def test_company_name_does_not_push_evidence_out():
    reranker = WordReranker()
    titles = [make_hit(f"t{i}", 0, f"Acme Cloud Technologies document {i}", 0.8) for i in range(8)]
    retriever = make_retriever([SALARY, *titles], reranker)
    hits = asyncio.run(
        retriever.retrieve("Vice President salary band Acme Cloud Technologies", role="admin")
    )
    assert SALARY.text in [h.text for h in hits]
    assert all("acme" not in q.lower() for q in reranker.queries)


def test_abbreviated_title_finds_the_spelled_out_row():
    hits = asyncio.run(make_retriever([SALARY, *TITLES]).retrieve("VP salary", role="admin"))
    assert SALARY.text in [h.text for h in hits]


def test_best_fused_chunk_survives_a_poor_rerank():
    class Backwards:
        def rerank(self, query, hits, top_k):
            return list(reversed(hits))[:top_k]

    retriever = make_retriever([SALARY, *TITLES], Backwards(), rerank_keep_fused=2)
    hits = asyncio.run(retriever.retrieve("salary", role="admin"))
    assert SALARY.text in [h.text for h in hits]
    assert len(hits) <= 5 + 2


@pytest.mark.parametrize(
    "message",
    [
        '"Who are you?"', "\u201cWho are you?\u201d", "WHO ARE YOU", "who are you\uff1f", "\u200bwho are you?",
        "who r u", "who're you?", "What\u2019s your name?", "Hi there, who are you?", "so who are you?",
        "who are you, and what can you do?", "what can you do for me?", "hey there :)", "hello, how are you?",
    ],
)
def test_small_talk_is_answered_without_retrieval(message):
    assert _match_assistant_meta_reply(message) is not None


@pytest.mark.parametrize(
    "message",
    ["who is vp", "who are you hiring?", "what is your refund policy?", "hi, what is the leave policy?",
     "help me find the travel policy", "who are your customers?"],
)
def test_real_questions_are_not_treated_as_small_talk(message):
    assert _match_assistant_meta_reply(message) is None


def test_small_talk_history_does_not_reach_the_planner():
    llm = RecordingLLM()
    pipeline = RAGPipeline(make_retriever([SALARY]), llm, enable_query_decomposition=True)
    history = [
        {"role": "user", "content": "who are you?"},
        {"role": "assistant", "content": "I'm the assistant for Acme Cloud Technologies."},
    ]
    result = asyncio.run(
        pipeline.ask_with_metrics("what is the vice president salary", role="admin", history=history)
    )
    assert result.llm_calls == 1
    assert result.sub_questions == ["what is the vice president salary"]


def test_context_budget_keeps_the_best_chunk_of_every_sub_question():
    from app.rag_pipeline import merge_hit_groups

    first = [make_hit("a", i, "a" * 100) for i in range(5)]
    second = [make_hit("b", 0, "b" * 100), first[0]]
    runs = [merge_hit_groups([first, second], max_chars=300) for _ in range(3)]
    kept, dropped = runs[0]
    assert runs[1] == runs[0] and runs[2] == runs[0]
    assert [(h.document_id, h.chunk_index) for h in kept] == [("a", 0), ("a", 1), ("b", 0)]
    assert ("a", 0, "duplicate") in dropped
    assert ("a", 4, "context_budget") in dropped


def test_heading_stays_with_its_table():
    table = "Level      Minimum\n" + "\n".join(f"Grade {i}    {i}0,000" for i in range(12))
    text = f"{'Intro sentence about pay. ' * 12}\n\n=====\n3. EQUITY GRANTS\n=====\n\n{table}"
    chunks = semantic_chunk_text(text, max_chunk_size=420, min_chunk_size=50, chunk_overlap=20)
    owner = next(c for c in chunks if "Grade 0" in c)
    assert "3. EQUITY GRANTS" in owner and "Grade 11" in owner


def test_docx_table_follows_its_heading():
    doc = DocxDocument()
    doc.add_heading("Card limits", level=1)
    doc.add_table(rows=1, cols=2).rows[0].cells[0].text = "Director 25,000"
    doc.add_heading("Travel", level=1)
    buffer = io.BytesIO()
    doc.save(buffer)
    text = extract_docx(buffer.getvalue())[0].text
    assert text.index("Card limits") < text.index("Director 25,000") < text.index("Travel")


def test_prompt_forbids_unsupported_qualifiers_and_titles_as_names():
    # Only checks the rules are sent. How well the model follows them needs a live run.
    prompt = SYSTEM_PROMPT.lower()
    assert "priority" in prompt and "severity" in prompt
    assert "job title is not a person" in prompt
    assert "vp of finance" in prompt


def test_salary_chunks_never_reach_non_admins_even_with_salary_history(test_settings, fake_embeddings):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            await ingestion.ingest_file(
                "bands.txt", b"Vice President salary bonus policy 220,000", allowed_roles=["admin"]
            )
            await ingestion.ingest_file(
                "leave.txt", b"Vice President leave policy and remote work days", allowed_roles=["admin", "all"]
            )
            llm = RecordingLLM(plan=["VP salary bonus policy"])
            retriever = VectorRetriever(
                fake_embeddings, store, use_hybrid_search=True, reranker=WordReranker(), rerank_keep_fused=2
            )
            pipeline = RAGPipeline(retriever, llm, enable_query_decomposition=True)
            history = [
                {"role": "user", "content": "vp salary?"},
                {"role": "assistant", "content": "The minimum is 220,000."},
            ]
            for roles in (["all"], ["all", "hr"], ["all", "finance"]):
                llm.calls.clear()
                result = await pipeline.ask_with_metrics(
                    "and the bonus policy?", role="user", match_roles=roles, history=history
                )
                assert "bands.txt" not in result.retrieved_sources
                assert "220,000" not in llm.answer_prompt
            # Same pipeline object right after an admin request: nothing may be carried over
            admin = await pipeline.ask_with_metrics("vice president salary bonus policy", role="admin", match_roles=["admin"])
            assert "bands.txt" in admin.retrieved_sources
            again = await pipeline.ask_with_metrics("vice president salary bonus policy", role="user", match_roles=["all"])
            assert "bands.txt" not in again.retrieved_sources
        finally:
            await store.close()

    asyncio.run(scenario())

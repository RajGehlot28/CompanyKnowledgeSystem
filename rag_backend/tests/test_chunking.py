"""Tests for semantic chunking with min/max size guards."""

import pytest

from app.text_chunker import chunk_sections, semantic_chunk_text
from app.text_extractor import ExtractedSection


def test_chunk_short_text_returns_single_chunk():
    result = semantic_chunk_text(
        "Short policy statement.", max_chunk_size=200, min_chunk_size=50, chunk_overlap=30
    )
    assert result == ["Short policy statement."]


def test_chunk_long_text_respects_max_size_guard():
    sentences = " ".join(
        f"Policy rule number {i} explains employee guidelines clearly." for i in range(30)
    )
    chunks = semantic_chunk_text(
        sentences, max_chunk_size=200, min_chunk_size=60, chunk_overlap=40
    )
    assert len(chunks) > 3
    for chunk in chunks:
        assert len(chunk) <= 200


def test_chunk_sections_preserves_page_and_sequential_indices():
    sections = [
        ExtractedSection(text="A " * 120, page=1),
        ExtractedSection(text="B " * 120, page=2),
    ]
    chunks = chunk_sections(
        sections, chunk_size=120, chunk_overlap=20, min_chunk_size=40
    )
    assert [c.chunk_index for c in chunks] == list(range(len(chunks)))
    assert any(c.page == 1 for c in chunks)
    assert any(c.page == 2 for c in chunks)


def test_chunk_invalid_guards_raise_value_error():
    with pytest.raises(ValueError):
        semantic_chunk_text("Some text", max_chunk_size=100, min_chunk_size=40, chunk_overlap=100)
    with pytest.raises(ValueError):
        semantic_chunk_text("Some text", max_chunk_size=100, min_chunk_size=100, chunk_overlap=20)

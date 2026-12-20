"""Tests for text chunking."""

import pytest

from app.text_chunker import chunk_sections, chunk_text
from app.text_extractor import ExtractedSection


def test_chunk_short_text_returns_single_chunk():
    result = chunk_text("Short policy statement.", chunk_size=200, chunk_overlap=30)
    assert result == ["Short policy statement."]


def test_chunk_long_text_respects_size_and_overlap():
    sentences = " ".join(f"Policy rule number {i} explains employee guidelines clearly." for i in range(30))
    chunks = chunk_text(sentences, chunk_size=200, chunk_overlap=40)
    assert len(chunks) > 3
    for chunk in chunks:
        assert len(chunk) <= 200
    # Verify consecutive chunks overlap partially
    assert chunks[0][-25:].strip().split()[-1] in chunks[1]


def test_chunk_sections_preserves_page_and_sequential_indices():
    sections = [
        ExtractedSection(text="A " * 120, page=1),
        ExtractedSection(text="B " * 120, page=2),
    ]
    chunks = chunk_sections(sections, chunk_size=120, chunk_overlap=20)
    assert [c.chunk_index for c in chunks] == list(range(len(chunks)))
    assert any(c.page == 1 for c in chunks)
    assert any(c.page == 2 for c in chunks)


def test_chunk_invalid_overlap_raises_value_error():
    with pytest.raises(ValueError):
        chunk_text("Some text", chunk_size=100, chunk_overlap=100)

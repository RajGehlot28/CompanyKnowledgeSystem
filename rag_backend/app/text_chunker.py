"""Splits extracted text into chunks at topic boundaries."""

from collections.abc import Callable
from dataclasses import dataclass
import re

import numpy as np

from app.text_extractor import ExtractedSection

EmbedTextsFn = Callable[[list[str]], list[list[float]]]

# Split on blank lines first, then line breaks or sentence endings
# "3. EQUITY GRANTS" is a numbered heading, not the end of a sentence
_UNIT_SPLIT_RE = re.compile(
    r"(?:\n\s*\n+|(?<=[.!?])(?<!\b\d\.)(?<!\b\d\d\.)\s+(?=[A-Z0-9#\"']))"
)
_RULE_LINE_RE = re.compile(r"[=\-_*~\s]+")
_MAX_HEADING_CHARS = 100


@dataclass(frozen=True)
class TextChunk:
    """Single semantic chunk ready for embedding and vector storage."""

    text: str
    chunk_index: int
    page: int | None = None


def _find_split_point(text: str, start: int, end: int) -> int:
    """Prefer splitting on paragraph, newline, sentence, or whitespace near the max guard."""
    window = text[start:end]
    search_floor = len(window) // 2

    for separator in ("\n\n", "\n", ". ", " "):
        idx = window.rfind(separator, search_floor)
        if idx != -1:
            return start + idx + len(separator)
    return end


def _split_oversized_unit(text: str, max_chunk_size: int, chunk_overlap: int) -> list[str]:
    """Split a single block that is longer than max_chunk_size, with overlap."""
    cleaned = text.strip()
    if len(cleaned) <= max_chunk_size:
        return [cleaned] if cleaned else []

    pieces: list[str] = []
    start = 0
    text_len = len(cleaned)

    while start < text_len:
        end = min(start + max_chunk_size, text_len)
        if end < text_len:
            end = _find_split_point(cleaned, start, end)

        piece = cleaned[start:end].strip()
        if piece:
            pieces.append(piece)

        if end >= text_len:
            break

        start = max(end - chunk_overlap, start + 1)

    return pieces


def _cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    a = np.asarray(vec_a, dtype=np.float32)
    b = np.asarray(vec_b, dtype=np.float32)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0.0:
        return 0.0
    return float(np.dot(a, b) / denom)


def _is_heading(unit: str) -> bool:
    """Tell whether a block is a lone title line, ignoring ===== style rules around it."""
    lines = [ln.strip() for ln in unit.splitlines() if not _RULE_LINE_RE.fullmatch(ln)]
    text = " ".join(line for line in lines if line)
    if not text:
        return True
    if re.fullmatch(r"\d{1,2}\.", text):
        return True
    return len(lines) == 1 and len(text) <= _MAX_HEADING_CHARS and text[-1] not in ".!?;,"


def _take_trailing_headings(parts: list[str], room: int) -> list[str]:
    """Remove headings from the end of parts, if something else is left and they fit in room."""
    start = len(parts)
    while start > 1 and _is_heading(parts[start - 1]):
        start -= 1
    headings = parts[start:]
    if sum(len(part) + 2 for part in headings) > room:
        return []
    del parts[start:]
    return headings


def _split_semantic_units(text: str, max_chunk_size: int, chunk_overlap: int) -> list[str]:
    """Break text into paragraph/sentence units, enforcing max_chunk_size on giant lines."""
    raw_units = [u.strip() for u in _UNIT_SPLIT_RE.split(text.strip()) if u.strip()]
    units: list[str] = []
    for unit in raw_units:
        if len(unit) <= max_chunk_size:
            units.append(unit)
        else:
            units.extend(_split_oversized_unit(unit, max_chunk_size, chunk_overlap))
    return units


def semantic_chunk_text(
    text: str,
    embed_fn: EmbedTextsFn | None = None,
    max_chunk_size: int = 1000,
    min_chunk_size: int = 250,
    chunk_overlap: int = 150,
    similarity_threshold: float = 0.55,
) -> list[str]:
    """Group units by topic similarity while enforcing min/max chunk size guards."""
    if max_chunk_size < 1:
        raise ValueError("max_chunk_size must be positive.")
    if chunk_overlap < 0 or chunk_overlap >= max_chunk_size:
        raise ValueError("chunk_overlap must be >= 0 and smaller than max_chunk_size.")
    if min_chunk_size < 0 or min_chunk_size >= max_chunk_size:
        raise ValueError("min_chunk_size must be >= 0 and smaller than max_chunk_size.")

    cleaned = text.strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chunk_size:
        return [cleaned]

    units = _split_semantic_units(cleaned, max_chunk_size=max_chunk_size, chunk_overlap=chunk_overlap)
    if len(units) <= 1:
        return units

    vectors: list[list[float]] | None = None
    if embed_fn is not None:
        try:
            vectors = embed_fn(units)
            if len(vectors) != len(units):
                vectors = None
        except Exception:
            vectors = None

    chunks: list[str] = []
    current_parts: list[str] = [units[0]]
    current_len = len(units[0])

    for idx in range(1, len(units)):
        unit = units[idx]
        candidate_len = current_len + 2 + len(unit)

        is_topic_shift = False
        if vectors is not None:
            sim = _cosine_similarity(vectors[idx - 1], vectors[idx])
            is_topic_shift = sim < similarity_threshold

        should_split = candidate_len > max_chunk_size or (
            is_topic_shift and current_len >= min_chunk_size
        )

        if should_split:
            # A heading belongs to what follows it
            headings = _take_trailing_headings(current_parts, max_chunk_size - len(unit))
            chunks.append("\n\n".join(current_parts))
            current_parts = [*headings, unit]
            current_len = len("\n\n".join(current_parts))
        else:
            current_parts.append(unit)
            current_len = candidate_len

    if current_parts:
        trailing = "\n\n".join(current_parts)
        # Merge a tiny trailing fragment back into the previous chunk when max guard allows
        if (
            chunks
            and len(trailing) < min_chunk_size
            and len(chunks[-1]) + 2 + len(trailing) <= max_chunk_size
        ):
            chunks[-1] = f"{chunks[-1]}\n\n{trailing}"
        else:
            chunks.append(trailing)

    return chunks


def chunk_sections(
    sections: list[ExtractedSection],
    chunk_size: int = 1000,
    chunk_overlap: int = 150,
    min_chunk_size: int = 250,
    embed_fn: EmbedTextsFn | None = None,
    similarity_threshold: float = 0.55,
) -> list[TextChunk]:
    """Semantically chunk extracted sections while keeping page numbers and sequential indices."""
    all_chunks: list[TextChunk] = []
    chunk_index = 0

    for section in sections:
        pieces = semantic_chunk_text(
            section.text,
            embed_fn=embed_fn,
            max_chunk_size=chunk_size,
            min_chunk_size=min_chunk_size,
            chunk_overlap=chunk_overlap,
            similarity_threshold=similarity_threshold,
        )
        for piece in pieces:
            all_chunks.append(
                TextChunk(text=piece, chunk_index=chunk_index, page=section.page)
            )
            chunk_index += 1

    return all_chunks

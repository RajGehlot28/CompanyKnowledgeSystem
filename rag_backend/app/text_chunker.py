"""Configurable text chunking preserving document section metadata."""

from dataclasses import dataclass

from app.text_extractor import ExtractedSection


@dataclass(frozen=True)
class TextChunk:
    """Single chunk ready for embedding and vector storage."""

    text: str
    chunk_index: int
    page: int | None = None


def _find_split_point(text: str, start: int, end: int) -> int:
    """Prefer splitting on paragraph, newline, or whitespace near the window end."""
    window = text[start:end]
    search_floor = len(window) // 2

    for separator in ("\n\n", "\n", ". ", " "):
        idx = window.rfind(separator, search_floor)
        if idx != -1:
            return start + idx + len(separator)
    return end


def chunk_text(text: str, chunk_size: int = 1000, chunk_overlap: int = 150) -> list[str]:
    """Split a single text string into overlapping chunks."""
    if chunk_size < 1:
        raise ValueError("chunk_size must be positive.")
    if chunk_overlap < 0 or chunk_overlap >= chunk_size:
        raise ValueError("chunk_overlap must be >= 0 and smaller than chunk_size.")

    cleaned = text.strip()
    if not cleaned:
        return []
    if len(cleaned) <= chunk_size:
        return [cleaned]

    chunks: list[str] = []
    start = 0
    text_len = len(cleaned)

    while start < text_len:
        end = min(start + chunk_size, text_len)
        if end < text_len:
            end = _find_split_point(cleaned, start, end)

        piece = cleaned[start:end].strip()
        if piece:
            chunks.append(piece)

        if end >= text_len:
            break

        next_start = max(end - chunk_overlap, start + 1)
        start = next_start

    return chunks


def chunk_sections(
    sections: list[ExtractedSection],
    chunk_size: int = 1000,
    chunk_overlap: int = 150,
) -> list[TextChunk]:
    """Chunk extracted sections while keeping page numbers and sequential indices."""
    all_chunks: list[TextChunk] = []
    chunk_index = 0

    for section in sections:
        pieces = chunk_text(section.text, chunk_size=chunk_size, chunk_overlap=chunk_overlap)
        for piece in pieces:
            all_chunks.append(
                TextChunk(text=piece, chunk_index=chunk_index, page=section.page)
            )
            chunk_index += 1

    return all_chunks

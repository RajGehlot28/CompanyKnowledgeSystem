"""In-memory text extraction for PDF, DOCX, and TXT documents."""

from dataclasses import dataclass
import io

from docx import Document as DocxDocument
from docx.table import Table
import fitz  # PyMuPDF

from app.exceptions import ExtractionError


@dataclass(frozen=True)
class ExtractedSection:
    """Text extracted from a single document page or logical section."""

    text: str
    page: int | None = None


def extract_pdf(data: bytes) -> list[ExtractedSection]:
    """Extract text page-by-page from PDF bytes without touching disk."""
    sections: list[ExtractedSection] = []
    try:
        with fitz.open(stream=data, filetype="pdf") as pdf:
            for page_index, page in enumerate(pdf, start=1):
                page_text = (page.get_text("text") or "").strip()
                if page_text:
                    sections.append(ExtractedSection(text=page_text, page=page_index))
    except Exception as exc:
        raise ExtractionError("Failed to extract text from PDF document.") from exc
    return sections


def extract_docx(data: bytes) -> list[ExtractedSection]:
    """Extract paragraph and table text from DOCX bytes."""
    parts: list[str] = []
    try:
        doc = DocxDocument(io.BytesIO(data))
        # Walk the body in order so a table stays under its heading
        for block in doc.iter_inner_content():
            if not isinstance(block, Table):
                text = block.text.strip()
                if text:
                    parts.append(text)
                continue
            for row in block.rows:
                row_text = " | ".join(cell.text.strip() for cell in row.cells if cell.text.strip())
                if row_text:
                    parts.append(row_text)
    except Exception as exc:
        raise ExtractionError("Failed to extract text from DOCX document.") from exc

    combined = "\n".join(parts).strip()
    if not combined:
        return []
    return [ExtractedSection(text=combined, page=None)]


def extract_txt(data: bytes) -> list[ExtractedSection]:
    """Decode UTF-8 text bytes into a single extracted section."""
    try:
        text = data.decode("utf-8-sig").strip()
    except UnicodeDecodeError as exc:
        raise ExtractionError("TXT document is not valid UTF-8 text.") from exc
    if not text:
        return []
    return [ExtractedSection(text=text, page=None)]


def extract_text(data: bytes, extension: str) -> list[ExtractedSection]:
    """Dispatch extraction by validated file extension."""
    ext = extension.lower()
    if ext == ".pdf":
        sections = extract_pdf(data)
    elif ext == ".docx":
        sections = extract_docx(data)
    elif ext == ".txt":
        sections = extract_txt(data)
    else:
        raise ExtractionError(f"Unsupported extension for extraction: {ext}")

    if not sections:
        raise ExtractionError("No readable text could be extracted from the document.")
    return sections

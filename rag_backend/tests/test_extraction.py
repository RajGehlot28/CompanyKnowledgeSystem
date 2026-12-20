"""Tests for PDF, DOCX, and TXT extraction."""

import io

from docx import Document as DocxDocument
import fitz
import pytest

from app.exceptions import ExtractionError
from app.text_extractor import extract_text


def _build_pdf(pages: list[str]) -> bytes:
    pdf = fitz.open()
    for text in pages:
        page = pdf.new_page()
        page.insert_text((72, 72), text)
    data = pdf.tobytes()
    pdf.close()
    return data


def _build_docx(paragraphs: list[str], table_rows: list[list[str]] | None = None) -> bytes:
    doc = DocxDocument()
    for paragraph in paragraphs:
        doc.add_paragraph(paragraph)
    if table_rows:
        table = doc.add_table(rows=len(table_rows), cols=len(table_rows[0]))
        for r_idx, row in enumerate(table_rows):
            for c_idx, value in enumerate(row):
                table.cell(r_idx, c_idx).text = value
    buffer = io.BytesIO()
    doc.save(buffer)
    return buffer.getvalue()


def test_extract_pdf_preserves_page_numbers():
    pdf_bytes = _build_pdf(["Remote work policy page one.", "Annual leave policy page two."])
    sections = extract_text(pdf_bytes, ".pdf")
    assert len(sections) == 2
    assert sections[0].page == 1
    assert "Remote work policy" in sections[0].text
    assert sections[1].page == 2
    assert "Annual leave policy" in sections[1].text


def test_extract_docx_reads_paragraphs_and_tables():
    docx_bytes = _build_docx(
        paragraphs=["Company onboarding overview."],
        table_rows=[["Benefit", "Coverage"], ["Health", "Full dental and medical"]],
    )
    sections = extract_text(docx_bytes, ".docx")
    assert len(sections) == 1
    assert sections[0].page is None
    assert "onboarding overview" in sections[0].text
    assert "Health | Full dental and medical" in sections[0].text


def test_extract_txt_handles_utf8_bom():
    raw = "\ufeffSecurity policy: rotate passwords regularly.".encode("utf-8")
    sections = extract_text(raw, ".txt")
    assert len(sections) == 1
    assert sections[0].text == "Security policy: rotate passwords regularly."


def test_extract_empty_txt_raises_extraction_error():
    with pytest.raises(ExtractionError):
        extract_text(b"   \n\t  ", ".txt")


def test_extract_corrupt_pdf_raises_extraction_error():
    with pytest.raises(ExtractionError):
        extract_text(b"%PDF-1.4 corrupted-binary-data", ".pdf")

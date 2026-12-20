"""Tests for upload validation, sanitization, and secret log redaction."""

import logging

import pytest

from app.exceptions import ValidationError
from app.logger import SecretRedactingFilter
from app.validation import resolve_allowed_roles, sanitize_filename, validate_upload


def test_sanitize_filename_blocks_path_traversal():
    with pytest.raises(ValidationError):
        sanitize_filename("../../etc/passwd.txt")
    with pytest.raises(ValidationError):
        sanitize_filename("..\\windows\\secret.pdf")


def test_sanitize_filename_cleans_unsafe_characters():
    assert sanitize_filename("Q1 Report (final)!.pdf") == "Q1 Report _final.pdf"


def test_validate_upload_rejects_unsupported_extension():
    with pytest.raises(ValidationError):
        validate_upload("script.exe", b"print('hi')", max_bytes=1024)


def test_validate_upload_rejects_empty_and_oversized_files():
    with pytest.raises(ValidationError):
        validate_upload("notes.txt", b"", max_bytes=1024)
    with pytest.raises(ValidationError):
        validate_upload("notes.txt", b"a" * 2048, max_bytes=1024)


def test_validate_upload_rejects_disguised_pdf_and_binary_txt():
    with pytest.raises(ValidationError):
        validate_upload("fake.pdf", b"not actually a pdf", max_bytes=1024)
    with pytest.raises(ValidationError):
        validate_upload("fake.docx", b"not a zip archive", max_bytes=1024)
    with pytest.raises(ValidationError):
        validate_upload("binary.txt", b"abc\x00def", max_bytes=1024)


def test_resolve_allowed_roles():
    assert resolve_allowed_roles("all") == ("all", ["admin", "user"])
    assert resolve_allowed_roles("admin_only") == ("admin_only", ["admin"])
    with pytest.raises(ValidationError):
        resolve_allowed_roles("superadmin")


def test_logger_redacts_secret_values():
    secret = "sk-super-secret-value-987654"
    redactor = SecretRedactingFilter(secrets=[secret])
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Error calling API with %s and api_key=abc123def",
        args=(secret,),
        exc_info=None,
    )
    redactor.filter(record)
    rendered = record.getMessage()
    assert secret not in rendered
    assert "abc123def" not in rendered
    assert "[REDACTED]" in rendered

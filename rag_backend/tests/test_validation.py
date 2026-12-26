"""Tests for upload validation, sanitization, ACL tags, and secret log redaction."""

import logging

import pytest

from app.auth import verify_internal_api_key
from app.exceptions import UnauthorizedError, ValidationError
from app.logger import SecretRedactingFilter
from app.validation import (
    normalize_allowed_roles,
    resolve_allowed_roles,
    sanitize_filename,
    validate_caller_match_roles,
    validate_department,
    validate_upload,
)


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


def test_resolve_allowed_roles_and_acl_tags():
    assert resolve_allowed_roles("all") == ("all", ["admin", "all"])
    assert resolve_allowed_roles("admin_only") == ("admin_only", ["admin"])
    assert resolve_allowed_roles("all", ["sales"]) == ("department", ["admin", "sales"])
    assert normalize_allowed_roles('["hr", "finance"]') == ["admin", "finance", "hr"]
    assert validate_caller_match_roles("admin", None) == ["admin"]
    assert validate_caller_match_roles("user", "all,engineering") == ["all", "engineering"]

    assert validate_department("customer_success") == "customer_success"
    assert normalize_allowed_roles('["admin", "customer_success"]') == ["admin", "customer_success"]
    assert validate_caller_match_roles("user", "all,customer_success") == ["all", "customer_success"]

    with pytest.raises(ValidationError):
        resolve_allowed_roles("superadmin")
    with pytest.raises(ValidationError):
        validate_caller_match_roles("user", "admin")
    with pytest.raises(ValidationError):
        validate_department("general")
    with pytest.raises(ValidationError):
        validate_department("bad dept!")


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


def test_internal_key_with_non_ascii_characters_is_rejected():
    with pytest.raises(UnauthorizedError):
        verify_internal_api_key("expected-key", "cl\u00e9")

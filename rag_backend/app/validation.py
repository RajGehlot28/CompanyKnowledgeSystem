"""Upload validation, filename sanitization, and content hashing."""

import hashlib
import io
from pathlib import PurePosixPath, PureWindowsPath
import re
import zipfile

import json

from app.config import (
    ALLOWED_EXTENSIONS,
    EMPLOYEE_ACL_TAGS,
    VALID_ACL_TAGS,
    VALID_DEPARTMENTS,
    VALID_SENSITIVITIES,
)
from app.exceptions import ValidationError

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._ -]+")
_MAX_FILENAME_LENGTH = 150
_MAX_DOCX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024  # 100 MB zip-bomb guard


def sanitize_filename(raw_filename: str | None) -> str:
    """Strip paths and unsafe characters from an uploaded filename."""
    if not raw_filename or not raw_filename.strip():
        raise ValidationError("Filename cannot be empty.")

    # Reject explicit null bytes and handle both POSIX and Windows separators
    if "\x00" in raw_filename:
        raise ValidationError("Filename contains invalid characters.")

    normalized = raw_filename.replace("\\", "/")
    if ".." in PurePosixPath(normalized).parts or ".." in PureWindowsPath(raw_filename).parts:
        raise ValidationError("Invalid filename: path traversal is not allowed.")

    base = PurePosixPath(normalized).name.strip()
    if not base or base in {".", ".."}:
        raise ValidationError("Invalid filename.")

    stem = PurePosixPath(base).stem
    suffix = PurePosixPath(base).suffix.lower()

    clean_stem = _SAFE_NAME_RE.sub("_", stem).strip(" ._")
    if not clean_stem:
        clean_stem = "document"

    max_stem_len = _MAX_FILENAME_LENGTH - len(suffix)
    clean_stem = clean_stem[:max_stem_len]
    return f"{clean_stem}{suffix}"


def validate_extension(filename: str) -> str:
    """Verify the sanitized filename uses a supported extension."""
    suffix = PurePosixPath(filename).suffix.lower()
    if suffix not in ALLOWED_EXTENSIONS:
        allowed = ", ".join(sorted(ALLOWED_EXTENSIONS))
        raise ValidationError(f"Unsupported file type '{suffix or 'unknown'}'. Allowed: {allowed}.")
    return suffix


def validate_file_size(data: bytes, max_bytes: int) -> None:
    """Ensure uploaded bytes are non-empty and within configured limits."""
    if not data:
        raise ValidationError("Uploaded file is empty.")
    if len(data) > max_bytes:
        max_mb = max_bytes / (1024 * 1024)
        raise ValidationError(f"File exceeds the maximum allowed size of {max_mb:.0f} MB.")


def validate_file_signature(data: bytes, extension: str) -> None:
    """Perform basic content-signature checks so disguised files are rejected."""
    if extension == ".pdf":
        if not data.startswith(b"%PDF-"):
            raise ValidationError("File content does not match a valid PDF document.")
        return

    if extension == ".docx":
        try:
            with zipfile.ZipFile(io.BytesIO(data), "r") as archive:
                names = archive.namelist()
                if "word/document.xml" not in names:
                    raise ValidationError("File content does not match a valid DOCX document.")
                total_uncompressed = sum(info.file_size for info in archive.infolist())
                if total_uncompressed > _MAX_DOCX_UNCOMPRESSED_BYTES:
                    raise ValidationError("DOCX uncompressed content exceeds the safety limit.")
        except zipfile.BadZipFile as exc:
            raise ValidationError("File content does not match a valid DOCX document.") from exc
        return

    if extension == ".txt":
        if b"\x00" in data:
            raise ValidationError("TXT file appears to contain binary data.")
        try:
            data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValidationError("TXT file must be valid UTF-8 encoded text.") from exc


def compute_content_hash(data: bytes) -> str:
    """Compute SHA-256 digest of raw document bytes for duplicate prevention."""
    return hashlib.sha256(data).hexdigest()


def validate_upload(raw_filename: str | None, data: bytes, max_bytes: int) -> tuple[str, str, str]:
    """Run all upload validations and return (safe_filename, extension, content_hash)."""
    safe_name = sanitize_filename(raw_filename)
    extension = validate_extension(safe_name)
    validate_file_size(data, max_bytes)
    validate_file_signature(data, extension)
    content_hash = compute_content_hash(data)
    return safe_name, extension, content_hash


def validate_department(department: str | None) -> str:
    """Validate document department metadata."""
    normalized = (department or "").strip().lower()
    if not normalized or normalized not in VALID_DEPARTMENTS:
        allowed = ", ".join(sorted(VALID_DEPARTMENTS))
        raise ValidationError(f"Invalid department '{normalized}'. Allowed: {allowed}.")
    return normalized


def validate_sensitivity(sensitivity: str | None) -> str:
    """Validate document sensitivity classification."""
    normalized = (sensitivity or "internal").strip().lower()
    if normalized not in VALID_SENSITIVITIES:
        allowed = ", ".join(sorted(VALID_SENSITIVITIES))
        raise ValidationError(f"Invalid sensitivity '{normalized}'. Allowed: {allowed}.")
    return normalized


def parse_allowed_roles_input(raw_value: str | list[str] | None) -> list[str]:
    """Parse allowed_roles provided as list, JSON array string, or comma-separated string."""
    if raw_value is None:
        return []
    if isinstance(raw_value, list):
        return [str(item) for item in raw_value]
    text = raw_value.strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if not isinstance(parsed, list):
                raise ValidationError("allowed_roles JSON value must be a list.")
            return [str(item) for item in parsed]
        except json.JSONDecodeError as exc:
            raise ValidationError("allowed_roles contains invalid JSON.") from exc
    return [part.strip() for part in text.split(",") if part.strip()]


def normalize_allowed_roles(raw_roles: str | list[str] | None) -> list[str]:
    """Validate ACL tags and ensure 'admin' is always included."""
    items = parse_allowed_roles_input(raw_roles)
    cleaned: set[str] = {"admin"}
    for item in items:
        tag = item.strip().lower()
        if not tag:
            continue
        if tag not in VALID_ACL_TAGS:
            allowed = ", ".join(sorted(VALID_ACL_TAGS))
            raise ValidationError(f"Invalid ACL role '{tag}'. Allowed: {allowed}.")
        cleaned.add(tag)
    return sorted(cleaned)


def validate_caller_match_roles(role: str, raw_roles: str | list[str] | None) -> list[str]:
    """Compute effective Qdrant MatchAny tags for the authenticated caller."""
    if role == "admin":
        return ["admin"]
    items = parse_allowed_roles_input(raw_roles)
    if not items:
        return ["all"]
    cleaned: set[str] = set()
    for item in items:
        tag = item.strip().lower()
        if tag == "admin":
            raise ValidationError("Non-admin callers cannot request admin ACL access.")
        if tag not in EMPLOYEE_ACL_TAGS:
            allowed = ", ".join(sorted(EMPLOYEE_ACL_TAGS))
            raise ValidationError(f"Invalid access tag '{tag}'. Allowed: {allowed}.")
        cleaned.add(tag)
    if not cleaned:
        return ["all"]
    return sorted(cleaned)


def derive_access_level(allowed_roles: list[str]) -> str:
    """Derive a compact display access level from normalized allowed_roles."""
    role_set = set(allowed_roles)
    if role_set <= {"admin"}:
        return "admin_only"
    if "all" in role_set:
        return "all"
    return "department"


def resolve_allowed_roles(
    access_level: str,
    raw_allowed_roles: str | list[str] | None = None,
) -> tuple[str, list[str]]:
    """Resolve explicit allowed_roles or fall back to legacy V1 access_level."""
    if raw_allowed_roles is not None and parse_allowed_roles_input(raw_allowed_roles):
        normalized_roles = normalize_allowed_roles(raw_allowed_roles)
        return derive_access_level(normalized_roles), normalized_roles

    normalized = (access_level or "all").strip().lower()
    if normalized == "all":
        return "all", ["admin", "all"]
    if normalized == "admin_only":
        return "admin_only", ["admin"]
    raise ValidationError("Invalid access_level. Use 'all', 'admin_only', or provide allowed_roles.")

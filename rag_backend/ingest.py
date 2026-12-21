"""Standalone CLI script to ingest company documents into Qdrant with ACL metadata.

Usage:
    cd rag_backend
    python ingest.py
    python ingest.py --dir ./company_docs
    python ingest.py --dry-run

Metadata resolution order:
    1. Entry matching filename or relative path in company_docs/acl_manifest.json
    2. Folder path defaults:
       - admin_only/...         -> department=executive, sensitivity=confidential, allowed_roles=["admin"]
       - all/<dept>/...         -> department=<dept>, sensitivity=internal, allowed_roles=["admin", <dept>]
       - all/...                -> department=operations, sensitivity=internal, allowed_roles=["admin", "all"]
"""

import argparse
import asyncio
from dataclasses import dataclass
import json
from pathlib import Path
import sys

from app.config import ALLOWED_EXTENSIONS, Settings, load_settings
from app.embedding_service import EmbeddingProvider, create_embedding_provider
from app.exceptions import AppError, DuplicateDocumentError
from app.ingestion_service import IngestionService
from app.logger import configure_logging, get_logger
from app.qdrant_store import QdrantStore

logger = get_logger("ingest")

DEFAULT_DOCS_DIR = Path(__file__).resolve().parent / "company_docs"
_KNOWN_DEPARTMENTS = {
    "hr",
    "sales",
    "legal",
    "finance",
    "engineering",
    "marketing",
    "operations",
}


@dataclass
class IngestSummary:
    uploaded: int = 0
    skipped_duplicate: int = 0
    skipped_unsupported: int = 0
    failed: int = 0


def _load_manifest(root_dir: Path) -> dict[str, dict]:
    manifest_path = root_dir / "acl_manifest.json"
    if not manifest_path.exists():
        return {}
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception as exc:
        logger.warning("Ignoring invalid acl_manifest.json: %s", exc)
        return {}


def _infer_metadata(
    file_path: Path,
    root_dir: Path,
    manifest: dict[str, dict],
    default_access_level: str,
) -> tuple[str, str, str, list[str] | None]:
    """Return (access_level, department, sensitivity, allowed_roles)."""
    rel_posix = file_path.relative_to(root_dir).as_posix()
    entry = manifest.get(rel_posix) or manifest.get(file_path.name)
    if isinstance(entry, dict):
        roles = entry.get("allowed_roles")
        dept = str(entry.get("department", "operations"))
        sens = str(entry.get("sensitivity", "internal"))
        level = "admin_only" if roles == ["admin"] else "all"
        return level, dept, sens, roles

    parts = [part.lower() for part in file_path.relative_to(root_dir).parts]
    if len(parts) >= 2 and parts[0] == "admin_only":
        dept = "legal" if any("legal" in p for p in parts[1:-1]) else (
            "hr" if "hr" in parts[1:-1] else "executive"
        )
        return "admin_only", dept, "confidential", ["admin"]

    if len(parts) >= 2 and parts[0] == "all":
        for folder in parts[1:-1]:
            if folder in _KNOWN_DEPARTMENTS:
                return "all", folder, "internal", ["admin", folder]
            if "legal" in folder:
                return "all", "legal", "internal", ["admin", "legal"]
        return "all", "operations", "internal", ["admin", "all"]

    fallback_roles = ["admin"] if default_access_level == "admin_only" else ["admin", "all"]
    return default_access_level, "operations", "internal", fallback_roles


def discover_files(root_dir: Path) -> tuple[list[Path], int]:
    """Recursively list supported document files inside root_dir safely."""
    resolved_root = root_dir.resolve()
    supported: list[Path] = []
    unsupported_count = 0

    for entry in sorted(root_dir.rglob("*")):
        if entry.is_dir():
            continue
        if (
            entry.name.startswith(".")
            or entry.name.lower() in {"readme.md", "acl_manifest.json"}
        ):
            continue
        if entry.is_symlink():
            logger.warning("Skipping symlink for safety: %s", entry.name)
            unsupported_count += 1
            continue

        resolved_entry = entry.resolve()
        try:
            resolved_entry.relative_to(resolved_root)
        except ValueError:
            logger.warning("Skipping file outside docs directory: %s", entry.name)
            unsupported_count += 1
            continue

        if entry.suffix.lower() not in ALLOWED_EXTENSIONS:
            logger.warning("Skipping unsupported file type: %s", entry.name)
            unsupported_count += 1
            continue

        supported.append(resolved_entry)

    return supported, unsupported_count


async def ingest_directory(
    root_dir: Path,
    settings: Settings,
    embedding_provider: EmbeddingProvider,
    vector_store: QdrantStore,
    default_access_level: str = "all",
    dry_run: bool = False,
) -> IngestSummary:
    """Ingest every supported file in root_dir once (duplicates skipped by SHA-256 hash)."""
    if not root_dir.exists() or not root_dir.is_dir():
        raise FileNotFoundError(f"Documents directory not found: {root_dir}")

    files, unsupported_count = discover_files(root_dir)
    manifest = _load_manifest(root_dir)
    summary = IngestSummary(skipped_unsupported=unsupported_count)

    if not files:
        print(f"No supported documents (.pdf, .docx, .txt) found in {root_dir}")
        return summary

    ingestion = IngestionService(
        settings=settings,
        embedding_provider=embedding_provider,
        vector_store=vector_store,
    )

    resolved_root = root_dir.resolve()
    print(f"Found {len(files)} document(s) in {root_dir}")

    for file_path in files:
        rel_path = file_path.relative_to(resolved_root)
        access_level, department, sensitivity, allowed_roles = _infer_metadata(
            file_path, resolved_root, manifest, default_access_level
        )

        if dry_run:
            print(
                f"[DRY-RUN] Would ingest: {rel_path} "
                f"(dept={department}, sensitivity={sensitivity}, allowed={allowed_roles})"
            )
            continue

        try:
            with file_path.open("rb") as fh:
                data = fh.read(settings.max_file_size_bytes + 1)
        except OSError as exc:
            summary.failed += 1
            print(f"[ERROR] {rel_path}: could not read file ({exc.strerror or 'I/O error'})")
            continue

        try:
            doc = await ingestion.ingest_file(
                raw_filename=file_path.name,
                data=data,
                access_level=access_level,
                department=department,
                sensitivity=sensitivity,
                allowed_roles=allowed_roles,
            )
            summary.uploaded += 1
            print(
                f"[UPLOADED] {rel_path} -> id={doc.document_id} "
                f"chunks={doc.chunk_count} dept={doc.department} allowed={doc.allowed_roles}"
            )
        except DuplicateDocumentError:
            summary.skipped_duplicate += 1
            print(f"[SKIPPED - ALREADY INGESTED] {rel_path}")
        except AppError as exc:
            summary.failed += 1
            print(f"[ERROR] {rel_path}: {exc.message}")
        except Exception:
            summary.failed += 1
            logger.exception("Unexpected error while ingesting '%s'", file_path.name)
            print(f"[ERROR] {rel_path}: unexpected error during ingestion.")

    print(
        f"\nIngestion complete -> uploaded={summary.uploaded}, "
        f"skipped_duplicate={summary.skipped_duplicate}, "
        f"skipped_unsupported={summary.skipped_unsupported}, "
        f"failed={summary.failed}"
    )
    return summary


async def _run_cli(args: argparse.Namespace) -> int:
    settings = load_settings()
    configure_logging(level=settings.log_level, secrets=settings._secrets)

    embedding_provider = create_embedding_provider(settings)
    vector_store = QdrantStore.from_settings(settings)

    try:
        summary = await ingest_directory(
            root_dir=Path(args.dir),
            settings=settings,
            embedding_provider=embedding_provider,
            vector_store=vector_store,
            default_access_level=args.access_level,
            dry_run=args.dry_run,
        )
        return 1 if summary.failed > 0 else 0
    finally:
        await vector_store.close()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Ingest company documents (.pdf, .docx, .txt) into Qdrant with ACL metadata."
    )
    parser.add_argument(
        "--dir",
        default=str(DEFAULT_DOCS_DIR),
        help="Path to documents folder (default: rag_backend/company_docs)",
    )
    parser.add_argument(
        "--access-level",
        choices=["all", "admin_only"],
        default="all",
        help="Fallback access level when no manifest entry or subfolder matches.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="List files and inferred ACL metadata without writing to Qdrant.",
    )
    args = parser.parse_args()
    sys.exit(asyncio.run(_run_cli(args)))


if __name__ == "__main__":
    main()

"""Standalone CLI script to ingest company documents into Qdrant (once only).

Usage:
    cd rag_backend
    python ingest.py
    python ingest.py --dir ./company_docs
    python ingest.py --dry-run

Folder access rules:
    company_docs/all/...         -> access_level = "all" (admin & user)
    company_docs/admin_only/...  -> access_level = "admin_only" (admin only)
    company_docs/<other>/...     -> access_level = "all" (or override via --access-level)
"""

import argparse
import asyncio
from dataclasses import dataclass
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


@dataclass
class IngestSummary:
    uploaded: int = 0
    skipped_duplicate: int = 0
    skipped_unsupported: int = 0
    failed: int = 0


def _infer_access_level(file_path: Path, root_dir: Path, default_level: str) -> str:
    """Infer access level from top-level folder under root_dir."""
    relative_parts = file_path.relative_to(root_dir).parts
    if len(relative_parts) >= 2:
        top_folder = relative_parts[0].lower()
        if top_folder == "admin_only":
            return "admin_only"
        if top_folder == "all":
            return "all"
    return default_level


def discover_files(root_dir: Path) -> tuple[list[Path], int]:
    """Recursively list supported document files inside root_dir safely."""
    resolved_root = root_dir.resolve()
    supported: list[Path] = []
    unsupported_count = 0

    for entry in sorted(root_dir.rglob("*")):
        if entry.is_dir():
            continue
        # Ignore hidden helper files (.gitkeep, .DS_Store) and docs README.md
        if entry.name.startswith(".") or entry.name.lower() == "readme.md":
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
        access_level = _infer_access_level(file_path, resolved_root, default_access_level)

        if dry_run:
            print(f"[DRY-RUN] Would ingest: {rel_path} (access={access_level})")
            continue

        # step-1: read file safely respecting max_file_size_bytes + 1
        try:
            with file_path.open("rb") as fh:
                data = fh.read(settings.max_file_size_bytes + 1)
        except OSError as exc:
            summary.failed += 1
            print(f"[ERROR] {rel_path}: could not read file ({exc.strerror or 'I/O error'})")
            continue

        # step-2: run full ingestion (duplicate SHA-256 check ensures once-only storage)
        try:
            doc = await ingestion.ingest_file(
                raw_filename=file_path.name,
                data=data,
                access_level=access_level,
            )
            summary.uploaded += 1
            print(
                f"[UPLOADED] {rel_path} -> id={doc.document_id} "
                f"chunks={doc.chunk_count} access={doc.access_level}"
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
        description="Ingest company documents (.pdf, .docx, .txt) into Qdrant once only."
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
        help="Default access level for files not inside all/ or admin_only/ (default: all)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="List files that would be ingested without writing to Qdrant.",
    )
    args = parser.parse_args()
    sys.exit(asyncio.run(_run_cli(args)))


if __name__ == "__main__":
    main()

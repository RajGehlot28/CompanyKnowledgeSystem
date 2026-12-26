"""Document ingestion: validate, extract, chunk, embed and store uploaded files."""

from datetime import datetime, timezone
import uuid

from app.config import Settings
from app.embedding_service import EmbeddingProvider
from app.exceptions import AppError, DuplicateDocumentError
from app.guardrails import scan_document
from app.logger import get_logger
from app.qdrant_store import DocumentMetadata, QdrantStore
from app.schemas import DocumentInfo, UploadResponse, UploadResultItem
from app.text_chunker import chunk_sections
from app.text_extractor import extract_text
from app.validation import (
    resolve_allowed_roles,
    validate_department,
    validate_upload,
)

logger = get_logger(__name__)


def metadata_to_schema(meta: DocumentMetadata) -> DocumentInfo:
    return DocumentInfo(
        document_id=meta.document_id,
        filename=meta.filename,
        file_type=meta.file_type,
        upload_timestamp=meta.upload_timestamp,
        department=meta.department,  # type: ignore[arg-type]
        allowed_roles=meta.allowed_roles,
        access_level=meta.access_level,  # type: ignore[arg-type]
        chunk_count=meta.chunk_count,
        content_hash=meta.content_hash,
    )


class IngestionService:
    """Handles validated document ingestion into Qdrant."""

    def __init__(
        self,
        settings: Settings,
        embedding_provider: EmbeddingProvider,
        vector_store: QdrantStore,
    ) -> None:
        self.settings = settings
        self.embedding_provider = embedding_provider
        self.vector_store = vector_store

    async def ingest_file(
        self,
        raw_filename: str | None,
        data: bytes,
        access_level: str = "all",
        department: str = "operations",
        allowed_roles: str | list[str] | None = None,
    ) -> DocumentInfo:
        """Ingest one uploaded file with ACL metadata and return stored info."""
        safe_name, extension, content_hash = validate_upload(
            raw_filename=raw_filename,
            data=data,
            max_bytes=self.settings.max_file_size_bytes,
        )
        clean_department = validate_department(department)
        normalized_level, normalized_roles = resolve_allowed_roles(
            access_level=access_level,
            raw_allowed_roles=allowed_roles,
        )

        existing_name = await self.vector_store.find_by_content_hash(content_hash)
        if existing_name is not None:
            raise DuplicateDocumentError(
                f"Duplicate document: content already uploaded as '{existing_name}'."
            )

        # Uploads are untrusted, so extraction works in memory and never writes to disk
        sections = extract_text(data, extension)

        warnings = scan_document("\n".join(section.text for section in sections))
        if warnings:
            logger.warning("Possible prompt injection in '%s': %s", safe_name, ", ".join(warnings))

        chunks = chunk_sections(
            sections=sections,
            chunk_size=self.settings.chunk_size,
            chunk_overlap=self.settings.chunk_overlap,
            min_chunk_size=self.settings.min_chunk_size,
            embed_fn=self.embedding_provider.embed_texts,
            similarity_threshold=self.settings.semantic_similarity_threshold,
        )
        if not chunks:
            raise AppError("Document produced no usable text chunks.", status_code=422)

        embeddings = self.embedding_provider.embed_texts([chunk.text for chunk in chunks])

        metadata = DocumentMetadata(
            document_id=str(uuid.uuid4()),
            filename=safe_name,
            file_type=extension.lstrip("."),
            upload_timestamp=datetime.now(timezone.utc).isoformat(),
            content_hash=content_hash,
            department=clean_department,
            allowed_roles=normalized_roles,
            access_level=normalized_level,
            chunk_count=len(chunks),
        )
        await self.vector_store.upsert_document(metadata, chunks, embeddings)
        return metadata_to_schema(metadata).model_copy(update={"warnings": list(warnings)})

    async def ingest_files(
        self,
        files: list[tuple[str | None, bytes]],
        access_level: str = "all",
        department: str = "operations",
        allowed_roles: str | list[str] | None = None,
    ) -> UploadResponse:
        """Process multiple uploaded files independently and summarize outcomes."""
        results: list[UploadResultItem] = []
        uploaded_count = 0
        duplicate_count = 0
        error_count = 0

        for raw_filename, data in files:
            display_name = (raw_filename or "unnamed").replace("\n", " ").replace("\r", " ")[:150]
            try:
                doc_info = await self.ingest_file(
                    raw_filename,
                    data,
                    access_level=access_level,
                    department=department,
                    allowed_roles=allowed_roles,
                )
                uploaded_count += 1
                results.append(
                    UploadResultItem(
                        filename=doc_info.filename,
                        status="uploaded",
                        document=doc_info,
                        message=(
                            "Uploaded, but it contains text that looks like instructions to the "
                            "AI. Please review the document."
                            if doc_info.warnings
                            else "Document uploaded and indexed successfully."
                        ),
                    )
                )
            except DuplicateDocumentError as exc:
                duplicate_count += 1
                results.append(
                    UploadResultItem(
                        filename=display_name,
                        status="duplicate",
                        message=exc.message,
                    )
                )
            except AppError as exc:
                error_count += 1
                results.append(
                    UploadResultItem(
                        filename=display_name,
                        status="error",
                        message=exc.message,
                    )
                )
            except Exception:
                error_count += 1
                logger.exception("Unexpected error ingesting '%s'", display_name)
                results.append(
                    UploadResultItem(
                        filename=display_name,
                        status="error",
                        message="An unexpected error occurred while processing this file.",
                    )
                )

        return UploadResponse(
            results=results,
            uploaded_count=uploaded_count,
            duplicate_count=duplicate_count,
            error_count=error_count,
        )

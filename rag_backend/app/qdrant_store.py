"""Qdrant storage for document chunks and their access-control metadata."""

from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any
import uuid

from qdrant_client import AsyncQdrantClient
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    MatchAny,
    MatchValue,
    PointStruct,
    VectorParams,
)

from app.config import Settings
from app.exceptions import VectorStoreError
from app.logger import get_logger
from app.text_chunker import TextChunk
from app.validation import derive_access_level

logger = get_logger(__name__)

_UPSERT_BATCH_SIZE = 100
_SCROLL_BATCH_SIZE = 250
_METADATA_FIELDS = [
    "document_id",
    "filename",
    "file_type",
    "upload_timestamp",
    "content_hash",
    "department",
    "allowed_roles",
    "access_level",
    "chunk_count",
]


@dataclass(frozen=True)
class DocumentMetadata:
    """Document-level ACL and inventory metadata stored on each chunk payload."""

    document_id: str
    filename: str
    file_type: str
    upload_timestamp: str
    content_hash: str
    department: str
    allowed_roles: list[str]
    access_level: str
    chunk_count: int


@dataclass(frozen=True)
class SearchHit:
    """Single vector similarity search result returned by Qdrant."""

    text: str
    document_id: str
    filename: str
    department: str
    page: int | None
    chunk_index: int
    score: float


def _acl_filter(role: str, match_roles: list[str] | None) -> Filter:
    """Match chunks whose allowed_roles include any of the caller's tags."""
    tags = match_roles or (["admin"] if role == "admin" else ["all"])
    return Filter(must=[FieldCondition(key="allowed_roles", match=MatchAny(any=tags))])


def _document_filter(document_id: str) -> Filter:
    return Filter(
        must=[FieldCondition(key="document_id", match=MatchValue(value=document_id))]
    )


def _hit_from_payload(payload: dict[str, Any] | None, score: float) -> SearchHit | None:
    """Build a SearchHit, or None when the stored chunk has no text."""
    payload = payload or {}
    text = str(payload.get("text", "")).strip()
    if not text:
        return None
    return SearchHit(
        text=text,
        document_id=str(payload.get("document_id", "")),
        filename=str(payload.get("filename", "unknown")),
        department=str(payload.get("department", "operations")),
        page=payload.get("page"),
        chunk_index=int(payload.get("chunk_index", 0)),
        score=float(score),
    )


class QdrantStore:
    """Async wrapper around a single Qdrant collection."""

    def __init__(
        self,
        collection_name: str,
        vector_size: int,
        client: AsyncQdrantClient,
    ) -> None:
        self.collection_name = collection_name
        self.vector_size = vector_size
        self.client = client

    @classmethod
    def from_settings(cls, settings: Settings) -> "QdrantStore":
        """Create a QdrantStore using server URL or local disk storage."""
        if settings.qdrant_url:
            logger.info("Connecting to Qdrant server collection '%s'", settings.qdrant_collection)
            client = AsyncQdrantClient(
                url=settings.qdrant_url,
                api_key=settings.qdrant_api_key or None,
            )
        else:
            Path(settings.qdrant_local_path).mkdir(parents=True, exist_ok=True)
            logger.info("Using local Qdrant storage collection '%s'", settings.qdrant_collection)
            client = AsyncQdrantClient(path=settings.qdrant_local_path)

        return cls(
            collection_name=settings.qdrant_collection,
            vector_size=settings.embedding_dimension,
            client=client,
        )

    async def ensure_collection(self) -> None:
        """Create the target collection if it does not already exist."""
        try:
            response = await self.client.get_collections()
            existing = {col.name for col in response.collections}
            if self.collection_name not in existing:
                await self.client.create_collection(
                    collection_name=self.collection_name,
                    vectors_config=VectorParams(
                        size=self.vector_size,
                        distance=Distance.COSINE,
                    ),
                )
                logger.info(
                    "Created Qdrant collection '%s' (dim=%d)",
                    self.collection_name,
                    self.vector_size,
                )
        except Exception as exc:
            raise VectorStoreError("Unable to initialize Qdrant collection.") from exc

    async def is_healthy(self) -> bool:
        try:
            await self.client.get_collections()
            return True
        except Exception:
            return False

    async def find_by_content_hash(self, content_hash: str) -> str | None:
        """Return existing filename if a document with the same SHA-256 hash exists."""
        await self.ensure_collection()
        try:
            points, _ = await self.client.scroll(
                collection_name=self.collection_name,
                scroll_filter=Filter(
                    must=[
                        FieldCondition(
                            key="content_hash",
                            match=MatchValue(value=content_hash),
                        )
                    ]
                ),
                limit=1,
                with_payload=["filename"],
                with_vectors=False,
            )
            if points:
                return str((points[0].payload or {}).get("filename", "existing document"))
            return None
        except Exception as exc:
            raise VectorStoreError("Failed to check for duplicate documents in Qdrant.") from exc

    async def upsert_document(
        self,
        metadata: DocumentMetadata,
        chunks: list[TextChunk],
        embeddings: list[list[float]],
    ) -> None:
        """Insert all chunk embeddings and ACL metadata for a document in batches."""
        if len(chunks) != len(embeddings):
            raise ValueError("Chunks and embeddings count must match.")

        await self.ensure_collection()

        points: list[PointStruct] = []
        for chunk, vector in zip(chunks, embeddings):
            points.append(
                PointStruct(
                    id=str(uuid.uuid4()),
                    vector=vector,
                    payload={
                        "document_id": metadata.document_id,
                        "filename": metadata.filename,
                        "file_type": metadata.file_type,
                        "upload_timestamp": metadata.upload_timestamp,
                        "content_hash": metadata.content_hash,
                        "department": metadata.department,
                        "allowed_roles": metadata.allowed_roles,
                        "access_level": metadata.access_level,
                        "chunk_count": metadata.chunk_count,
                        "chunk_index": chunk.chunk_index,
                        "page": chunk.page,
                        "text": chunk.text,
                    },
                )
            )

        try:
            for start in range(0, len(points), _UPSERT_BATCH_SIZE):
                batch = points[start : start + _UPSERT_BATCH_SIZE]
                await self.client.upsert(
                    collection_name=self.collection_name,
                    points=batch,
                )
            logger.info(
                "Stored %d chunks for document_id=%s (%s, dept=%s, allowed=%s)",
                len(points),
                metadata.document_id,
                metadata.filename,
                metadata.department,
                metadata.allowed_roles,
            )
        except Exception as exc:
            await self._discard_partial_document(metadata.document_id)
            raise VectorStoreError("Failed to store document vectors in Qdrant.") from exc

    async def _discard_partial_document(self, document_id: str) -> None:
        """Remove batches already stored for a failed upload.

        Leftover chunks would stay searchable, and their content hash would make
        the retry look like a duplicate.
        """
        try:
            await self.client.delete(
                collection_name=self.collection_name,
                points_selector=_document_filter(document_id),
            )
        except Exception as exc:
            logger.warning(
                "Could not remove partial upload for document_id=%s: %s",
                document_id,
                type(exc).__name__,
            )

    async def search(
        self,
        query_vector: list[float],
        top_k: int,
        role: str,
        match_roles: list[str] | None = None,
    ) -> list[SearchHit]:
        """Run vector similarity search pre-filtered by authorized ACL tags."""
        await self.ensure_collection()
        role_filter = _acl_filter(role, match_roles)
        try:
            response = await self.client.query_points(
                collection_name=self.collection_name,
                query=query_vector,
                query_filter=role_filter,
                limit=top_k,
                with_payload=True,
            )
        except Exception as exc:
            raise VectorStoreError("Vector similarity search failed in Qdrant.") from exc

        hits = (_hit_from_payload(point.payload, point.score) for point in response.points)
        return [hit for hit in hits if hit is not None]

    async def scroll_chunks_for_roles(
        self,
        role: str,
        match_roles: list[str] | None = None,
    ) -> list[SearchHit]:
        """Fetch every chunk the caller may read, for BM25 scoring in memory."""
        await self.ensure_collection()
        role_filter = _acl_filter(role, match_roles)
        hits: list[SearchHit] = []
        offset = None
        try:
            while True:
                points, offset = await self.client.scroll(
                    collection_name=self.collection_name,
                    scroll_filter=role_filter,
                    limit=_SCROLL_BATCH_SIZE,
                    offset=offset,
                    with_payload=[
                        "document_id",
                        "filename",
                        "department",
                        "page",
                        "chunk_index",
                        "text",
                    ],
                    with_vectors=False,
                )
                for point in points:
                    hit = _hit_from_payload(point.payload, score=0.0)
                    if hit is not None:
                        hits.append(hit)
                if offset is None:
                    break
        except Exception as exc:
            raise VectorStoreError("Failed to fetch authorized chunks for hybrid search.") from exc
        return hits

    def _payload_to_metadata(self, payload: dict[str, Any]) -> DocumentMetadata:
        roles = list(payload.get("allowed_roles", ["admin"]))
        return DocumentMetadata(
            document_id=str(payload.get("document_id", "")),
            filename=str(payload.get("filename", "unknown")),
            file_type=str(payload.get("file_type", "")),
            upload_timestamp=str(payload.get("upload_timestamp", "")),
            content_hash=str(payload.get("content_hash", "")),
            department=str(payload.get("department", "operations")),
            allowed_roles=roles,
            access_level=str(payload.get("access_level") or derive_access_level(roles)),
            chunk_count=int(payload.get("chunk_count", 0)),
        )

    async def get_document_metadata(self, document_id: str) -> DocumentMetadata | None:
        """Fetch metadata for a single document_id from Qdrant."""
        await self.ensure_collection()
        try:
            points, _ = await self.client.scroll(
                collection_name=self.collection_name,
                scroll_filter=_document_filter(document_id),
                limit=1,
                with_payload=_METADATA_FIELDS,
                with_vectors=False,
            )
            if not points:
                return None
            return self._payload_to_metadata(points[0].payload or {})
        except Exception as exc:
            raise VectorStoreError("Failed to fetch document metadata from Qdrant.") from exc

    async def update_document_metadata(
        self,
        document_id: str,
        department: str,
        allowed_roles: list[str],
    ) -> DocumentMetadata | None:
        """Update ACL metadata on all chunks for document_id without re-embedding."""
        existing = await self.get_document_metadata(document_id)
        if existing is None:
            return None

        access_level = derive_access_level(allowed_roles)
        try:
            await self.client.set_payload(
                collection_name=self.collection_name,
                payload={
                    "department": department,
                    "allowed_roles": allowed_roles,
                    "access_level": access_level,
                },
                points=_document_filter(document_id),
            )
            logger.info(
                "Updated ACL metadata for document_id=%s (dept=%s, allowed=%s)",
                document_id,
                department,
                allowed_roles,
            )
            return replace(
                existing,
                department=department,
                allowed_roles=allowed_roles,
                access_level=access_level,
            )
        except Exception as exc:
            raise VectorStoreError("Failed to update document metadata in Qdrant.") from exc

    async def list_documents(
        self,
        role: str,
        match_roles: list[str] | None = None,
    ) -> list[DocumentMetadata]:
        """List unique documents visible to the caller, newest first."""
        await self.ensure_collection()
        scroll_filter = None
        if role != "admin":
            scroll_filter = _acl_filter(role, match_roles)

        documents: dict[str, DocumentMetadata] = {}
        offset = None

        try:
            while True:
                points, offset = await self.client.scroll(
                    collection_name=self.collection_name,
                    scroll_filter=scroll_filter,
                    limit=_SCROLL_BATCH_SIZE,
                    offset=offset,
                    with_payload=_METADATA_FIELDS,
                    with_vectors=False,
                )
                for point in points:
                    meta = self._payload_to_metadata(point.payload or {})
                    if meta.document_id and meta.document_id not in documents:
                        documents[meta.document_id] = meta
                if offset is None:
                    break
        except Exception as exc:
            raise VectorStoreError("Failed to list documents from Qdrant.") from exc

        return sorted(
            documents.values(),
            key=lambda item: item.upload_timestamp,
            reverse=True,
        )

    async def document_exists(self, document_id: str) -> bool:
        """Check whether any chunks exist for the given document_id."""
        await self.ensure_collection()
        try:
            points, _ = await self.client.scroll(
                collection_name=self.collection_name,
                scroll_filter=_document_filter(document_id),
                limit=1,
                with_payload=False,
                with_vectors=False,
            )
            return bool(points)
        except Exception as exc:
            raise VectorStoreError("Failed to check document existence in Qdrant.") from exc

    async def delete_document(self, document_id: str) -> bool:
        """Delete all vector points belonging to document_id."""
        exists = await self.document_exists(document_id)
        if not exists:
            return False

        try:
            await self.client.delete(
                collection_name=self.collection_name,
                points_selector=_document_filter(document_id),
            )
            logger.info("Deleted vectors for document_id=%s", document_id)
            return True
        except Exception as exc:
            raise VectorStoreError("Failed to delete document vectors from Qdrant.") from exc

    async def close(self) -> None:
        await self.client.close()

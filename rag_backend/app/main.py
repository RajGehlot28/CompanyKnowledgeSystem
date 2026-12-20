"""FastAPI application entry point for the Enterprise Knowledge RAG backend."""

from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse

from app.auth import Role, make_auth_dependencies
from app.config import Settings, load_settings
from app.embedding_service import EmbeddingProvider, create_embedding_provider
from app.exceptions import AppError, NotFoundError, ValidationError
from app.ingestion_service import IngestionService, metadata_to_schema
from app.llm_service import LLMProvider, create_llm_provider
from app.logger import configure_logging, get_logger
from app.qdrant_store import QdrantStore
from app.rag_pipeline import RAGPipeline
from app.retriever import VectorRetriever
from app.schemas import (
    AskRequest,
    AskResponse,
    DeleteDocumentResponse,
    DocumentListResponse,
    HealthResponse,
    UploadResponse,
)

logger = get_logger(__name__)


def create_app(
    settings: Settings | None = None,
    embedding_provider: EmbeddingProvider | None = None,
    vector_store: QdrantStore | None = None,
    llm_provider: LLMProvider | None = None,
) -> FastAPI:
    """Create and wire the FastAPI app (injectable dependencies for tests)."""
    active_settings = settings or load_settings()
    configure_logging(level=active_settings.log_level, secrets=active_settings._secrets)

    active_embeddings = embedding_provider or create_embedding_provider(active_settings)
    active_store = vector_store or QdrantStore.from_settings(active_settings)
    active_llm = llm_provider

    def _get_llm() -> LLMProvider:
        nonlocal active_llm
        if active_llm is None:
            active_llm = create_llm_provider(active_settings)
        return active_llm

    retriever = VectorRetriever(
        embedding_provider=active_embeddings,
        vector_store=active_store,
        top_k=active_settings.top_k,
        min_similarity_score=active_settings.min_similarity_score,
    )
    ingestion_service = IngestionService(
        settings=active_settings,
        embedding_provider=active_embeddings,
        vector_store=active_store,
    )

    _, get_caller_role, get_admin_role = make_auth_dependencies(active_settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        try:
            await active_store.ensure_collection()
        except Exception as exc:
            logger.warning("Qdrant not ready at startup: %s", exc)
        yield
        await active_store.close()

    app = FastAPI(
        title="Enterprise Knowledge Intelligence Platform - RAG API (V1)",
        version="1.0.0",
        lifespan=lifespan,
    )

    @app.exception_handler(AppError)
    async def handle_app_error(_: Request, exc: AppError) -> JSONResponse:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})

    @app.exception_handler(Exception)
    async def handle_unexpected_error(_: Request, exc: Exception) -> JSONResponse:
        logger.error("Unhandled exception: %s", type(exc).__name__)
        return JSONResponse(
            status_code=500,
            content={"detail": "An internal server error occurred."},
        )

    @app.get("/health", response_model=HealthResponse)
    async def health() -> HealthResponse:
        qdrant_ok = await active_store.is_healthy()
        return HealthResponse(
            status="ok" if qdrant_ok else "degraded",
            qdrant_connected=qdrant_ok,
            collection=active_settings.qdrant_collection,
        )

    @app.post("/documents", response_model=UploadResponse)
    async def upload_documents(
        files: list[UploadFile] = File(...),
        access_level: str = Form(default="all"),
        _: Role = Depends(get_admin_role),
    ) -> UploadResponse:
        if not files:
            raise ValidationError("At least one file must be uploaded.")
        if len(files) > active_settings.max_files_per_upload:
            raise ValidationError(
                f"Cannot upload more than {active_settings.max_files_per_upload} files at once."
            )

        payloads: list[tuple[str | None, bytes]] = []
        max_read = active_settings.max_file_size_bytes + 1
        for upload in files:
            # Read at most max_bytes + 1 so oversized uploads cannot exhaust RAM
            data = await upload.read(max_read)
            payloads.append((upload.filename, data))
            await upload.close()

        return await ingestion_service.ingest_files(payloads, access_level=access_level)

    @app.get("/documents", response_model=DocumentListResponse)
    async def list_documents(
        role: Role = Depends(get_caller_role),
    ) -> DocumentListResponse:
        docs = await active_store.list_documents(role=role)
        return DocumentListResponse(documents=[metadata_to_schema(d) for d in docs])

    @app.delete("/documents/{document_id}", response_model=DeleteDocumentResponse)
    async def delete_document(
        document_id: str,
        _: Role = Depends(get_admin_role),
    ) -> DeleteDocumentResponse:
        if not document_id or len(document_id) > 100:
            raise ValidationError("Invalid document ID.")

        deleted = await active_store.delete_document(document_id)
        if not deleted:
            raise NotFoundError("Document not found.")

        return DeleteDocumentResponse(
            document_id=document_id,
            deleted=True,
            message="Document and its associated vectors were deleted.",
        )

    @app.post("/ask", response_model=AskResponse)
    async def ask_question(
        request: AskRequest,
        header_role: Role = Depends(get_caller_role),
    ) -> AskResponse:
        # Reject mismatched role claims between header and body
        if request.role != header_role:
            raise ValidationError("Role mismatch between request header and body.")
        cleaned = request.question.strip()
        if not cleaned:
            raise ValidationError("Question cannot be empty.")

        pipeline = RAGPipeline(retriever=retriever, llm_provider=_get_llm())
        return await pipeline.ask(question=cleaned, role=header_role)

    return app


app = create_app()

"""FastAPI entry point for the RAG backend."""

import asyncio
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse

from app.auth import CallerContext, Role, make_auth_dependencies
from app.config import Settings, load_settings
from app.embedding_service import EmbeddingProvider, create_embedding_provider
from app.eval_service import EvalService
from app.exceptions import AppError, NotFoundError, ValidationError
from app.ingestion_service import IngestionService, metadata_to_schema
from app.llm_service import LLMProvider, create_llm_provider
from app.logger import configure_logging, get_logger
from app.observability import ObservabilityManager
from app.qdrant_store import QdrantStore
from app.rag_pipeline import RAGPipeline
from app.reranker import Reranker, create_reranker
from app.retriever import VectorRetriever
from app.schemas import (
    AskRequest,
    AskResponse,
    DeleteDocumentResponse,
    DocumentInfo,
    DocumentListResponse,
    EvalRemarkRequest,
    EvalRunItemRequest,
    HealthResponse,
    UpdateDocumentMetadataRequest,
    UploadResponse,
)
from app.validation import normalize_allowed_roles, validate_caller_match_roles, validate_department

logger = get_logger(__name__)


def create_app(
    settings: Settings | None = None,
    embedding_provider: EmbeddingProvider | None = None,
    vector_store: QdrantStore | None = None,
    llm_provider: LLMProvider | None = None,
    judge_llm_provider: LLMProvider | None = None,
    eval_service: EvalService | None = None,
    reranker: Reranker | None = None,
    observability: ObservabilityManager | None = None,
) -> FastAPI:
    """Create the FastAPI app. Tests can pass in fakes for any dependency."""
    active_settings = settings or load_settings()
    configure_logging(level=active_settings.log_level, secrets=active_settings._secrets)

    active_observability = observability or ObservabilityManager.from_settings(active_settings)
    active_embeddings = embedding_provider or create_embedding_provider(active_settings)
    active_store = vector_store or QdrantStore.from_settings(active_settings)
    active_reranker = reranker if reranker is not None else create_reranker(active_settings)
    active_llm = llm_provider
    active_judge_llm = judge_llm_provider
    active_eval_service = eval_service or EvalService()

    def _get_llm() -> LLMProvider:
        nonlocal active_llm
        if active_llm is None:
            active_llm = create_llm_provider(active_settings)
        return active_llm

    def _get_judge_llm() -> LLMProvider:
        nonlocal active_judge_llm
        if active_judge_llm is None:
            active_judge_llm = create_llm_provider(
                active_settings,
                model_override=active_settings.eval_judge_model,
            )
        return active_judge_llm

    retriever = VectorRetriever(
        embedding_provider=active_embeddings,
        vector_store=active_store,
        top_k=active_settings.top_k,
        min_similarity_score=active_settings.min_similarity_score,
        use_hybrid_search=active_settings.use_hybrid_search,
        candidate_k=active_settings.candidate_k,
        reranker=active_reranker,
        rerank_top_k=active_settings.rerank_top_k,
        rerank_keep_fused=active_settings.rerank_keep_fused,
        observability=active_observability,
    )

    def _build_pipeline() -> RAGPipeline:
        return RAGPipeline(
            retriever=retriever,
            llm_provider=_get_llm(),
            enable_query_decomposition=active_settings.enable_query_decomposition,
            max_sub_questions=active_settings.max_sub_questions,
            observability=active_observability,
            model_name=active_settings.llm_model,
            provider_name=active_settings.llm_provider,
            capture_rag_context=active_settings.capture_rag_context,
            max_context_chars=active_settings.max_context_chars,
            injection_guard=active_settings.injection_guard,
            private_values=active_settings.private_values,
        )

    ingestion_service = IngestionService(
        settings=active_settings,
        embedding_provider=active_embeddings,
        vector_store=active_store,
    )

    _, get_caller_context, get_admin_role = make_auth_dependencies(active_settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        try:
            await active_store.ensure_collection()
        except Exception as exc:
            logger.warning("Qdrant not ready at startup: %s", exc)
        if active_settings.preload_models:
            # Otherwise the first visitor waits for both models to load
            await asyncio.to_thread(active_embeddings.embed_query, "warm up")
            await asyncio.to_thread(active_reranker.warm_up)
        yield
        active_observability.flush()
        active_observability.shutdown()
        await active_store.close()

    app = FastAPI(
        title="Enterprise Knowledge Intelligence Platform - RAG API",
        version="5.0.0",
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
        department: str = Form(default="operations"),
        allowed_roles: str | None = Form(default=None),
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
            data = await upload.read(max_read)
            payloads.append((upload.filename, data))
            await upload.close()

        return await ingestion_service.ingest_files(
            payloads,
            access_level=access_level,
            department=department,
            allowed_roles=allowed_roles,
        )

    @app.get("/documents", response_model=DocumentListResponse)
    async def list_documents(
        caller: CallerContext = Depends(get_caller_context),
    ) -> DocumentListResponse:
        docs = await active_store.list_documents(
            role=caller.role,
            match_roles=caller.allowed_roles,
        )
        return DocumentListResponse(documents=[metadata_to_schema(d) for d in docs])

    @app.patch("/documents/{document_id}", response_model=DocumentInfo)
    async def update_document_metadata(
        document_id: str,
        request: UpdateDocumentMetadataRequest,
        _: Role = Depends(get_admin_role),
    ) -> DocumentInfo:
        if not document_id or len(document_id) > 100:
            raise ValidationError("Invalid document ID.")

        clean_department = validate_department(request.department)
        normalized_roles = normalize_allowed_roles(request.allowed_roles)
        updated = await active_store.update_document_metadata(
            document_id=document_id,
            department=clean_department,
            allowed_roles=normalized_roles,
        )
        if updated is None:
            raise NotFoundError("Document not found.")
        return metadata_to_schema(updated)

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
        http_request: Request,
        caller: CallerContext = Depends(get_caller_context),
    ) -> AskResponse:
        if request.role != caller.role:
            raise ValidationError("Role mismatch between request header and body.")
        cleaned = request.question.strip()
        if not cleaned:
            raise ValidationError("Question cannot be empty.")

        match_roles = caller.allowed_roles
        if request.allowed_roles is not None:
            body_roles = validate_caller_match_roles(caller.role, request.allowed_roles)
            if caller.role != "admin" and body_roles != caller.allowed_roles:
                raise ValidationError("Allowed roles mismatch between header and body.")
            match_roles = body_roles

        pipeline = _build_pipeline()
        raw_session_id = (http_request.headers.get("X-Conversation-Id") or "").strip()[:100] or None
        raw_user_id = (http_request.headers.get("X-User-Id") or "").strip()[:64] or None
        history_payload = [msg.model_dump() for msg in request.history]
        return await pipeline.ask(
            question=cleaned,
            role=caller.role,
            match_roles=match_roles,
            history=history_payload,
            session_id=raw_session_id,
            user_id=raw_user_id,
        )

    @app.get("/eval/runs")
    async def list_eval_runs(_: Role = Depends(get_admin_role)):
        return {
            "runs": active_eval_service.list_runs(),
            "judge_model": active_settings.eval_judge_model,
        }

    @app.get("/eval/runs/{run_id}")
    async def get_eval_run(run_id: str, _: Role = Depends(get_admin_role)):
        return active_eval_service.get_run(run_id)

    @app.post("/eval/runs/{run_id}/run-item")
    async def run_eval_item(
        run_id: str,
        request: EvalRunItemRequest,
        _: Role = Depends(get_admin_role),
    ):
        pipeline = _build_pipeline()
        return await active_eval_service.run_item(
            run_id=run_id,
            item_id=request.item_id,
            pipeline=pipeline,
            judge_llm=_get_judge_llm(),
        )

    @app.patch("/eval/runs/{run_id}/items/{item_id}")
    async def remark_eval_item(
        run_id: str,
        item_id: str,
        request: EvalRemarkRequest,
        _: Role = Depends(get_admin_role),
    ):
        return active_eval_service.save_human_remark(
            run_id=run_id,
            item_id=item_id,
            human_score=request.human_score,
            human_note=request.human_note,
        )

    return app


app = create_app()

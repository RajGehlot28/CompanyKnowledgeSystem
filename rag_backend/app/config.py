"""Application configuration loaded from environment variables."""

from dataclasses import dataclass, field
import os
from pathlib import Path
from typing import FrozenSet

from dotenv import load_dotenv

load_dotenv()

VALID_ROLES: FrozenSet[str] = frozenset({"admin", "user"})
EMPLOYEE_DEPARTMENTS: FrozenSet[str] = frozenset(
    {"hr", "sales", "legal", "finance", "engineering", "marketing", "operations"}
)
RESERVED_DEPARTMENT_SLUGS: FrozenSet[str] = frozenset(
    {"admin", "all", "general", "user", "public", "internal", "confidential", "system", "none"}
)
ALLOWED_EXTENSIONS: FrozenSet[str] = frozenset({".pdf", ".docx", ".txt"})
COMPANY_NAME = "Acme Cloud Technologies"
INSUFFICIENT_CONTEXT_MESSAGE = (
    "I couldn't find any relevant information in the documents you have access to."
)


def _get_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"Environment variable {name} must be an integer.") from exc
    if value < minimum:
        raise ValueError(f"Environment variable {name} must be >= {minimum}.")
    return value


def _get_float(name: str, default: float, minimum: float = 0.0, maximum: float = 1.0) -> float:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"Environment variable {name} must be a float.") from exc
    if not (minimum <= value <= maximum):
        raise ValueError(f"Environment variable {name} must be between {minimum} and {maximum}.")
    return value


def _get_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    normalized = raw.strip().lower()
    if normalized in {"true", "1", "yes", "on"}:
        return True
    if normalized in {"false", "0", "no", "off"}:
        return False
    raise ValueError(f"Environment variable {name} must be a boolean.")


@dataclass(frozen=True)
class Settings:
    """Immutable runtime settings for the RAG service."""

    app_env: str = "development"
    host: str = "127.0.0.1"
    port: int = 8000
    log_level: str = "INFO"

    # Shared secret used by the Node gateway to authenticate internal calls
    internal_api_key: str = ""

    # Qdrant configuration (uses local disk mode when QDRANT_URL is empty)
    qdrant_url: str = ""
    qdrant_api_key: str = ""
    qdrant_local_path: str = str(Path(__file__).resolve().parent.parent / "qdrant_storage")
    qdrant_collection: str = "enterprise_knowledge"

    # Embedding configuration
    embedding_provider: str = "sentence_transformers"  # sentence_transformers | openai
    embedding_model: str = "all-MiniLM-L6-v2"
    embedding_dimension: int = 384
    embedding_api_key: str = ""
    # Load the local models at startup instead of on the first question
    preload_models: bool = False

    # LLM configuration (gemini | groq | openai | openai_compatible)
    llm_provider: str = "gemini"
    llm_model: str = "gemini-3.5-flash-lite"
    llm_api_key: str = ""
    llm_base_url: str = ""
    llm_temperature: float = 0.0
    llm_max_tokens: int = 1024
    llm_timeout_seconds: int = 30
    eval_judge_model: str = "gemini-3.5-flash-lite"

    # Ingestion and retrieval
    chunk_size: int = 1000
    chunk_overlap: int = 150
    min_chunk_size: int = 250
    semantic_similarity_threshold: float = 0.55
    top_k: int = 5
    candidate_k: int = 15
    rerank_top_k: int = 5
    # Best search hits per query that are kept even when the reranker scores them low
    rerank_keep_fused: int = 2
    max_context_chars: int = 24000
    # block | flag (log only, useful when tuning the patterns) | off
    injection_guard: str = "block"
    use_hybrid_search: bool = True
    reranker_provider: str = "cross_encoder"  # cross_encoder | none
    reranker_model: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    rerank_min_score: float = -8.0
    enable_query_decomposition: bool = True
    max_sub_questions: int = 5
    min_similarity_score: float = 0.25
    max_file_size_mb: int = 10
    max_files_per_upload: int = 10

    # Tracing (disabled unless both Langfuse keys are set)
    langfuse_enabled: bool = False
    langfuse_public_key: str = ""
    langfuse_secret_key: str = ""
    langfuse_base_url: str = "https://cloud.langfuse.com"
    capture_rag_context: bool = False

    # Secret values registered for log redaction
    _secrets: tuple[str, ...] = field(default=(), repr=False)

    @property
    def max_file_size_bytes(self) -> int:
        return self.max_file_size_mb * 1024 * 1024

    @property
    def private_values(self) -> tuple[str, ...]:
        """Keys and secrets that must never appear in an answer."""
        return self._secrets

    def validate(self) -> None:
        if self.chunk_overlap >= self.chunk_size:
            raise ValueError("CHUNK_OVERLAP must be smaller than CHUNK_SIZE.")
        if self.min_chunk_size >= self.chunk_size:
            raise ValueError("MIN_CHUNK_SIZE must be smaller than CHUNK_SIZE.")
        if self.rerank_top_k > self.candidate_k:
            raise ValueError("RERANK_TOP_K must be <= CANDIDATE_K.")
        if self.embedding_provider not in {"sentence_transformers", "openai"}:
            raise ValueError("EMBEDDING_PROVIDER must be 'sentence_transformers' or 'openai'.")
        if self.reranker_provider not in {"cross_encoder", "none"}:
            raise ValueError("RERANKER_PROVIDER must be 'cross_encoder' or 'none'.")
        if self.injection_guard not in {"block", "flag", "off"}:
            raise ValueError("INJECTION_GUARD must be 'block', 'flag', or 'off'.")
        if self.llm_provider not in {"gemini", "groq", "openai", "openai_compatible"}:
            raise ValueError(
                "LLM_PROVIDER must be 'gemini', 'groq', 'openai', or 'openai_compatible'."
            )
        if self.app_env == "production" and not self.internal_api_key:
            raise ValueError("INTERNAL_API_KEY is required in production.")


def load_settings() -> Settings:
    """Load and validate settings from current environment variables."""
    llm_provider = os.getenv("LLM_PROVIDER", "gemini").strip().lower()
    llm_api_key = os.getenv("LLM_API_KEY", "").strip()
    if not llm_api_key:
        if llm_provider == "gemini":
            llm_api_key = os.getenv("GEMINI_API_KEY", "").strip()
        elif llm_provider == "groq":
            llm_api_key = os.getenv("GROQ_API_KEY", "").strip()
        else:
            llm_api_key = os.getenv("OPENAI_API_KEY", "").strip()

    embedding_api_key = os.getenv("EMBEDDING_API_KEY", "").strip() or os.getenv(
        "OPENAI_API_KEY", ""
    ).strip()
    internal_api_key = os.getenv("INTERNAL_API_KEY", "").strip()
    qdrant_api_key = os.getenv("QDRANT_API_KEY", "").strip()
    app_env = os.getenv("APP_ENV", "development").strip().lower()
    langfuse_public_key = os.getenv("LANGFUSE_PUBLIC_KEY", "").strip()
    langfuse_secret_key = os.getenv("LANGFUSE_SECRET_KEY", "").strip()
    langfuse_base_url = os.getenv("LANGFUSE_BASE_URL", "https://cloud.langfuse.com").strip().rstrip("/")
    langfuse_enabled = _get_bool(
        "LANGFUSE_ENABLED",
        bool(langfuse_public_key and langfuse_secret_key),
    )
    # Traces would contain document text, so never allow this outside development
    capture_rag_context = _get_bool("CAPTURE_RAG_CONTEXT", False) and app_env == "development"

    embedding_provider = os.getenv("EMBEDDING_PROVIDER", "sentence_transformers").strip().lower()
    default_dim = 384 if embedding_provider == "sentence_transformers" else 1536
    raw_local_path = os.getenv("QDRANT_LOCAL_PATH", "./qdrant_storage").strip()
    local_path = Path(raw_local_path)
    resolved_local_path = str(
        local_path if local_path.is_absolute() else (Path(__file__).resolve().parent.parent / local_path).resolve()
    )

    secrets = tuple(
        s
        for s in (internal_api_key, qdrant_api_key, llm_api_key, embedding_api_key, langfuse_secret_key)
        if s
    )

    settings = Settings(
        app_env=app_env,
        host=os.getenv("RAG_HOST", "127.0.0.1").strip(),
        port=_get_int("RAG_PORT", 8000, minimum=1),
        log_level=os.getenv("LOG_LEVEL", "INFO").strip().upper(),
        internal_api_key=internal_api_key,
        qdrant_url=os.getenv("QDRANT_URL", "").strip(),
        qdrant_api_key=qdrant_api_key,
        qdrant_local_path=resolved_local_path,
        qdrant_collection=os.getenv("QDRANT_COLLECTION", "enterprise_knowledge").strip(),
        embedding_provider=embedding_provider,
        embedding_model=os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2").strip(),
        embedding_dimension=_get_int("EMBEDDING_DIMENSION", default_dim, minimum=1),
        embedding_api_key=embedding_api_key,
        preload_models=_get_bool("PRELOAD_MODELS", False),
        llm_provider=llm_provider,
        llm_model=os.getenv("LLM_MODEL", "gemini-3.5-flash-lite").strip(),
        llm_api_key=llm_api_key,
        llm_base_url=os.getenv("LLM_BASE_URL", "").strip(),
        llm_temperature=_get_float("LLM_TEMPERATURE", 0.0, minimum=0.0, maximum=2.0),
        llm_max_tokens=_get_int("LLM_MAX_TOKENS", 1024, minimum=64),
        llm_timeout_seconds=_get_int("LLM_TIMEOUT_SECONDS", 30, minimum=5),
        eval_judge_model=os.getenv(
            "EVAL_JUDGE_MODEL",
            os.getenv("LLM_MODEL", "gemini-3.5-flash-lite"),
        ).strip(),
        chunk_size=_get_int("CHUNK_SIZE", 1000, minimum=100),
        chunk_overlap=_get_int("CHUNK_OVERLAP", 150, minimum=0),
        min_chunk_size=_get_int("MIN_CHUNK_SIZE", 250, minimum=50),
        semantic_similarity_threshold=_get_float(
            "SEMANTIC_SIMILARITY_THRESHOLD", 0.55, minimum=0.0, maximum=1.0
        ),
        top_k=_get_int("TOP_K", 5, minimum=1),
        candidate_k=_get_int("CANDIDATE_K", 15, minimum=1),
        rerank_top_k=_get_int("RERANK_TOP_K", 5, minimum=1),
        rerank_keep_fused=_get_int("RERANK_KEEP_FUSED", 2, minimum=0),
        max_context_chars=_get_int("MAX_CONTEXT_CHARS", 24000, minimum=1000),
        injection_guard=os.getenv("INJECTION_GUARD", "block").strip().lower(),
        use_hybrid_search=_get_bool("USE_HYBRID_SEARCH", True),
        reranker_provider=os.getenv("RERANKER_PROVIDER", "cross_encoder").strip().lower(),
        reranker_model=os.getenv(
            "RERANKER_MODEL", "cross-encoder/ms-marco-MiniLM-L-6-v2"
        ).strip(),
        rerank_min_score=_get_float("RERANK_MIN_SCORE", -8.0, minimum=-50.0, maximum=50.0),
        enable_query_decomposition=_get_bool("ENABLE_QUERY_DECOMPOSITION", True),
        max_sub_questions=_get_int("MAX_SUB_QUESTIONS", 5, minimum=2),
        min_similarity_score=_get_float("MIN_SIMILARITY_SCORE", 0.25, minimum=0.0, maximum=1.0),
        max_file_size_mb=_get_int("MAX_FILE_SIZE_MB", 10, minimum=1),
        max_files_per_upload=_get_int("MAX_FILES_PER_UPLOAD", 10, minimum=1),
        langfuse_enabled=langfuse_enabled,
        langfuse_public_key=langfuse_public_key,
        langfuse_secret_key=langfuse_secret_key,
        langfuse_base_url=langfuse_base_url,
        capture_rag_context=capture_rag_context,
        _secrets=secrets,
    )
    settings.validate()
    return settings

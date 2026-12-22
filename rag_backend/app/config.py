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
VALID_DEPARTMENTS: FrozenSet[str] = EMPLOYEE_DEPARTMENTS | {"executive"}
VALID_ACL_TAGS: FrozenSet[str] = EMPLOYEE_DEPARTMENTS | {"admin", "all"}
EMPLOYEE_ACL_TAGS: FrozenSet[str] = EMPLOYEE_DEPARTMENTS | {"all"}
RESERVED_DEPARTMENT_SLUGS: FrozenSet[str] = frozenset(
    {"admin", "all", "general", "user", "public", "internal", "confidential", "system", "none"}
)
ALLOWED_EXTENSIONS: FrozenSet[str] = frozenset({".pdf", ".docx", ".txt"})
INSUFFICIENT_CONTEXT_MESSAGE = (
    "I couldn't find sufficient information in the uploaded documents to answer this question."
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

    # LLM configuration (gemini | groq | openai | openai_compatible)
    llm_provider: str = "gemini"
    llm_model: str = "gemini-3.5-flash-lite"
    llm_api_key: str = ""
    llm_base_url: str = ""
    llm_temperature: float = 0.0
    llm_max_tokens: int = 1024
    llm_timeout_seconds: int = 30
    eval_judge_model: str = "gemini-3.5-flash-lite"

    # Ingestion & retrieval parameters
    chunk_size: int = 1000
    chunk_overlap: int = 150
    top_k: int = 5
    min_similarity_score: float = 0.25
    max_file_size_mb: int = 10
    max_files_per_upload: int = 10

    # Secret values registered for log redaction
    _secrets: tuple[str, ...] = field(default=(), repr=False)

    @property
    def max_file_size_bytes(self) -> int:
        return self.max_file_size_mb * 1024 * 1024

    def validate(self) -> None:
        if self.chunk_overlap >= self.chunk_size:
            raise ValueError("CHUNK_OVERLAP must be smaller than CHUNK_SIZE.")
        if self.embedding_provider not in {"sentence_transformers", "openai"}:
            raise ValueError("EMBEDDING_PROVIDER must be 'sentence_transformers' or 'openai'.")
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

    default_dim = 384 if os.getenv("EMBEDDING_PROVIDER", "sentence_transformers") == "sentence_transformers" else 1536

    secrets = tuple(
        s for s in (internal_api_key, qdrant_api_key, llm_api_key, embedding_api_key) if s
    )

    settings = Settings(
        app_env=os.getenv("APP_ENV", "development").strip().lower(),
        host=os.getenv("RAG_HOST", "127.0.0.1").strip(),
        port=_get_int("RAG_PORT", 8000, minimum=1),
        log_level=os.getenv("LOG_LEVEL", "INFO").strip().upper(),
        internal_api_key=internal_api_key,
        qdrant_url=os.getenv("QDRANT_URL", "").strip(),
        qdrant_api_key=qdrant_api_key,
        qdrant_local_path=os.getenv(
            "QDRANT_LOCAL_PATH",
            str(Path(__file__).resolve().parent.parent / "qdrant_storage"),
        ).strip(),
        qdrant_collection=os.getenv("QDRANT_COLLECTION", "enterprise_knowledge").strip(),
        embedding_provider=os.getenv("EMBEDDING_PROVIDER", "sentence_transformers").strip().lower(),
        embedding_model=os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2").strip(),
        embedding_dimension=_get_int("EMBEDDING_DIMENSION", default_dim, minimum=1),
        embedding_api_key=embedding_api_key,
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
        top_k=_get_int("TOP_K", 5, minimum=1),
        min_similarity_score=_get_float("MIN_SIMILARITY_SCORE", 0.25, minimum=0.0, maximum=1.0),
        max_file_size_mb=_get_int("MAX_FILE_SIZE_MB", 10, minimum=1),
        max_files_per_upload=_get_int("MAX_FILES_PER_UPLOAD", 10, minimum=1),
        _secrets=secrets,
    )
    settings.validate()
    return settings

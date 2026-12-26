"""Request and response models for the API."""

from typing import Literal

from pydantic import BaseModel, Field

UserRole = Literal["admin", "user"]
Department = str
AccessLevel = Literal["all", "department", "admin_only"]


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=4000)


class AskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    role: UserRole
    allowed_roles: list[str] | None = None
    history: list[ChatMessage] = Field(default_factory=list, max_length=10)


class Citation(BaseModel):
    document_id: str
    filename: str
    department: str = "operations"
    pages: list[int] = Field(default_factory=list)
    score: float
    excerpt: str


class GuardrailEvent(BaseModel):
    type: Literal["question_blocked", "question_flagged", "answer_withheld"]
    rules: list[str] = Field(default_factory=list)


class AskResponse(BaseModel):
    answer: str
    citations: list[Citation] = Field(default_factory=list)
    insufficient_context: bool = False
    role: UserRole
    # The gateway counts these against the user's daily limit
    total_tokens: int = 0
    # For the gateway's security log. It removes these before replying to the browser
    guardrail_events: list[GuardrailEvent] = Field(default_factory=list)


class DocumentInfo(BaseModel):
    document_id: str
    filename: str
    file_type: str
    upload_timestamp: str
    department: Department = "operations"
    allowed_roles: list[str]
    access_level: AccessLevel
    chunk_count: int
    content_hash: str = ""
    # Signs of hidden instructions, reported once at upload
    warnings: list[str] = Field(default_factory=list)


class UpdateDocumentMetadataRequest(BaseModel):
    department: Department
    allowed_roles: list[str] = Field(..., min_length=1)


class UploadResultItem(BaseModel):
    filename: str
    status: Literal["uploaded", "duplicate", "error"]
    document: DocumentInfo | None = None
    message: str


class UploadResponse(BaseModel):
    results: list[UploadResultItem]
    uploaded_count: int
    duplicate_count: int
    error_count: int


class DocumentListResponse(BaseModel):
    documents: list[DocumentInfo]


class DeleteDocumentResponse(BaseModel):
    document_id: str
    deleted: bool
    message: str


class HealthResponse(BaseModel):
    status: str
    qdrant_connected: bool
    collection: str


class EvalRunItemRequest(BaseModel):
    item_id: str = Field(..., min_length=1, max_length=20)


class EvalRemarkRequest(BaseModel):
    human_score: float | None = None
    human_note: str = Field(default="", max_length=500)

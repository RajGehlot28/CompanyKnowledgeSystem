"""Pydantic models for API requests and responses (V2 ACL metadata)."""

from typing import Literal

from pydantic import BaseModel, Field

UserRole = Literal["admin", "user"]
Department = Literal[
    "hr",
    "sales",
    "legal",
    "finance",
    "engineering",
    "marketing",
    "operations",
    "executive",
]
Sensitivity = Literal["public", "internal", "confidential"]
AccessLevel = Literal["all", "department", "admin_only"]


class AskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    role: UserRole
    allowed_roles: list[str] | None = None


class Citation(BaseModel):
    document_id: str
    filename: str
    department: str = "operations"
    pages: list[int] = Field(default_factory=list)
    score: float
    excerpt: str


class AskResponse(BaseModel):
    answer: str
    citations: list[Citation] = Field(default_factory=list)
    insufficient_context: bool = False
    role: UserRole


class DocumentInfo(BaseModel):
    document_id: str
    filename: str
    file_type: str
    upload_timestamp: str
    department: Department = "operations"
    sensitivity: Sensitivity = "internal"
    allowed_roles: list[str]
    access_level: AccessLevel
    chunk_count: int
    content_hash: str = ""


class UpdateDocumentMetadataRequest(BaseModel):
    department: Department
    sensitivity: Sensitivity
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

"""Pydantic models for API requests and responses."""

from typing import Literal

from pydantic import BaseModel, Field

UserRole = Literal["admin", "user"]
AccessLevel = Literal["all", "admin_only"]


class AskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    role: UserRole


class Citation(BaseModel):
    document_id: str
    filename: str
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
    allowed_roles: list[UserRole]
    access_level: AccessLevel
    chunk_count: int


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

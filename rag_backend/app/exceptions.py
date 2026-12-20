"""Custom exception hierarchy for clean API error mapping."""


class AppError(Exception):
    """Base error with a safe user-facing message and HTTP status code."""

    status_code: int = 500

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        if status_code is not None:
            self.status_code = status_code


class ValidationError(AppError):
    status_code = 400


class UnauthorizedError(AppError):
    status_code = 401


class ForbiddenError(AppError):
    status_code = 403


class NotFoundError(AppError):
    status_code = 404


class DuplicateDocumentError(AppError):
    status_code = 409


class ExtractionError(AppError):
    status_code = 422


class EmbeddingError(AppError):
    status_code = 502


class VectorStoreError(AppError):
    status_code = 503


class LLMServiceError(AppError):
    status_code = 502

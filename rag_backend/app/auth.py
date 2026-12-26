"""Internal service authentication and ACL header validation helpers."""

from dataclasses import dataclass
import hmac
from typing import Literal

from fastapi import Depends, Header

from app.config import VALID_ROLES, Settings
from app.exceptions import ForbiddenError, UnauthorizedError, ValidationError
from app.validation import validate_caller_match_roles

Role = Literal["admin", "user"]


@dataclass(frozen=True)
class CallerContext:
    role: Role
    allowed_roles: list[str]


def verify_internal_api_key(
    expected_key: str,
    provided_key: str | None,
) -> None:
    """Verify the shared internal key using constant-time comparison."""
    if not expected_key:
        raise UnauthorizedError("Internal API authentication is not configured.")
    # Compare bytes: compare_digest raises TypeError on non-ASCII strings
    if not provided_key or not hmac.compare_digest(provided_key.encode(), expected_key.encode()):
        raise UnauthorizedError("Invalid or missing internal API key.")


def validate_role(raw_role: str | None) -> Role:
    """Validate and normalize role forwarded by the Node backend."""
    if not raw_role:
        raise ValidationError("User role is required.")
    normalized = raw_role.strip().lower()
    if normalized not in VALID_ROLES:
        raise ValidationError("Invalid user role.")
    return normalized  # type: ignore[return-value]


def require_admin(role: Role) -> None:
    """Enforce backend admin authorization for document management actions."""
    if role != "admin":
        raise ForbiddenError("Admin role is required to perform this action.")


def make_auth_dependencies(settings: Settings):
    """Create FastAPI dependencies bound to the active Settings instance."""

    def get_internal_caller(
        x_internal_api_key: str | None = Header(default=None, alias="X-Internal-API-Key"),
    ) -> None:
        verify_internal_api_key(settings.internal_api_key, x_internal_api_key)

    def get_caller_role(
        _: None = Depends(get_internal_caller),
        x_user_role: str | None = Header(default=None, alias="X-User-Role"),
    ) -> Role:
        return validate_role(x_user_role)

    def get_caller_context(
        role: Role = Depends(get_caller_role),
        x_allowed_roles: str | None = Header(default=None, alias="X-Allowed-Roles"),
    ) -> CallerContext:
        effective_tags = validate_caller_match_roles(role, x_allowed_roles)
        return CallerContext(role=role, allowed_roles=effective_tags)

    def get_admin_role(
        role: Role = Depends(get_caller_role),
    ) -> Role:
        require_admin(role)
        return role

    return get_internal_caller, get_caller_context, get_admin_role

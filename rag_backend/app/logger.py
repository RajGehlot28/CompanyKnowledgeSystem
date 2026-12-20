"""Structured safe logging with secret redaction."""

import logging
import re
from typing import Iterable

_KEY_PATTERN = re.compile(
    r"(?i)(api[_-]?key|token|secret|password|authorization)([\"']?\s*[:=]\s*[\"']?)([^\"'\s,;]+)"
)


class SecretRedactingFilter(logging.Filter):
    """Mask known secret values and common credential patterns in log records."""

    def __init__(self, secrets: Iterable[str] = ()) -> None:
        super().__init__()
        self._secrets = tuple(s for s in secrets if s and len(s) >= 6)

    def _redact(self, text: str) -> str:
        sanitized = _KEY_PATTERN.sub(r"\1\2[REDACTED]", text)
        for secret in self._secrets:
            if secret in sanitized:
                sanitized = sanitized.replace(secret, "[REDACTED]")
        return sanitized

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = self._redact(record.msg)
        if record.args:
            if isinstance(record.args, dict):
                record.args = {
                    k: self._redact(v) if isinstance(v, str) else v
                    for k, v in record.args.items()
                }
            elif isinstance(record.args, tuple):
                record.args = tuple(
                    self._redact(a) if isinstance(a, str) else a for a in record.args
                )
        return True


def configure_logging(level: str = "INFO", secrets: Iterable[str] = ()) -> None:
    """Configure application-wide logging once with redaction enabled."""
    root_logger = logging.getLogger()
    root_logger.setLevel(getattr(logging, level.upper(), logging.INFO))

    if not root_logger.handlers:
        handler = logging.StreamHandler()
        formatter = logging.Formatter(
            "%(asctime)s | %(levelname)s | %(name)s | %(message)s"
        )
        handler.setFormatter(formatter)
        root_logger.addHandler(handler)

    redactor = SecretRedactingFilter(secrets)
    for handler in root_logger.handlers:
        # replace existing redactors so updated secret sets apply cleanly
        handler.filters = [
            f for f in handler.filters if not isinstance(f, SecretRedactingFilter)
        ]
        handler.addFilter(redactor)


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(name)

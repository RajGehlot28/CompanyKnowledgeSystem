"""Vendor-neutral OpenTelemetry (OTLP/HTTP) tracing exported to Langfuse (V5)."""

import base64
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from typing import Any

from app.config import Settings
from app.logger import get_logger

logger = get_logger(__name__)

_MAX_ATTR_LEN = 1200


def _sanitize_attr_value(value: Any, *, max_len: int | None = _MAX_ATTR_LEN) -> Any:
    """Coerce values to OTel-safe primitives and cap long text payloads unless uncapped."""
    if value is None:
        return None
    if isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if max_len is None or len(value) <= max_len:
            return value
        return value[: max_len - 3] + "..."
    if isinstance(value, (list, tuple)):
        items = [str(item) for item in value[:20]]
        joined = ", ".join(items)
        if max_len is None or len(joined) <= max_len:
            return joined
        return joined[: max_len - 3] + "..."
    text = str(value)
    if max_len is None or len(text) <= max_len:
        return text
    return text[: max_len - 3] + "..."


class _NoOpSpan:
    """Zero-overhead fallback span used when tracing is disabled."""

    def set_attribute(self, key: str, value: Any) -> None:
        del key, value

    def set_attributes(self, attrs: Mapping[str, Any]) -> None:
        del attrs


def set_span_attributes(
    span: Any,
    attrs: Mapping[str, Any],
    *,
    preserve_length_keys: frozenset[str] | set[str] = frozenset(),
) -> None:
    """Safely attach sanitized non-null attributes to an active OTel span."""
    if span is None or isinstance(span, _NoOpSpan):
        return
    for key, raw in attrs.items():
        clean = _sanitize_attr_value(
            raw,
            max_len=None if key in preserve_length_keys else _MAX_ATTR_LEN,
        )
        if clean is None:
            continue
        try:
            span.set_attribute(key, clean)
        except Exception:
            continue


class ObservabilityManager:
    """Manages OTel TracerProvider exporting spans via OTLP/HTTP to Langfuse."""

    def __init__(self, tracer_provider: Any | None = None, enabled: bool = False) -> None:
        self._provider = tracer_provider
        self.enabled = bool(enabled and tracer_provider is not None)
        self._tracer = (
            tracer_provider.get_tracer("enterprise_knowledge_rag", "5.0.0")
            if self.enabled
            else None
        )

    @classmethod
    def disabled(cls) -> "ObservabilityManager":
        return cls(tracer_provider=None, enabled=False)

    @classmethod
    def from_settings(cls, settings: Settings) -> "ObservabilityManager":
        """Build an OTLP/HTTP TracerProvider pointing at Langfuse, or safe no-op."""
        if not settings.langfuse_enabled:
            return cls.disabled()
        if not settings.langfuse_public_key or not settings.langfuse_secret_key:
            logger.info("Langfuse tracing enabled without keys; running in no-op mode.")
            return cls.disabled()

        try:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
            from opentelemetry.sdk.resources import Resource
            from opentelemetry.sdk.trace import TracerProvider
            from opentelemetry.sdk.trace.export import BatchSpanProcessor
        except Exception as exc:
            logger.warning("OpenTelemetry packages unavailable (%s); tracing disabled.", exc)
            return cls.disabled()

        endpoint = f"{settings.langfuse_base_url.rstrip('/')}/api/public/otel/v1/traces"
        auth_bytes = f"{settings.langfuse_public_key}:{settings.langfuse_secret_key}".encode("utf-8")
        auth_header = f"Basic {base64.b64encode(auth_bytes).decode('ascii')}"

        resource = Resource.create(
            {
                "service.name": "enterprise-knowledge-rag",
                "service.version": "5.0.0",
                "deployment.environment": settings.app_env,
            }
        )
        provider = TracerProvider(resource=resource)
        exporter = OTLPSpanExporter(
            endpoint=endpoint,
            headers={"Authorization": auth_header},
            timeout=10,
        )
        provider.add_span_processor(BatchSpanProcessor(exporter))
        logger.info("OpenTelemetry tracing configured -> %s", endpoint)
        return cls(tracer_provider=provider, enabled=True)

    @contextmanager
    def start_span(
        self,
        name: str,
        attributes: Mapping[str, Any] | None = None,
        observation_type: str = "span",
    ) -> Iterator[Any]:
        """Context manager emitting a nested span with safe attribute & error capture."""
        if not self.enabled or self._tracer is None:
            yield _NoOpSpan()
            return

        with self._tracer.start_as_current_span(name) as span:
            set_span_attributes(span, {"langfuse.observation.type": observation_type})
            if attributes:
                set_span_attributes(span, attributes)
            try:
                yield span
            except Exception as exc:
                try:
                    from opentelemetry.trace import Status, StatusCode

                    span.record_exception(exc)
                    span.set_status(Status(StatusCode.ERROR, type(exc).__name__))
                except Exception:
                    pass
                raise

    def flush(self, timeout_millis: int = 5000) -> bool:
        if self._provider is None:
            return True
        try:
            return bool(self._provider.force_flush(timeout_millis))
        except Exception as exc:
            logger.warning("Failed to flush OpenTelemetry spans: %s", type(exc).__name__)
            return False

    def shutdown(self) -> None:
        if self._provider is None:
            return
        try:
            self._provider.shutdown()
        except Exception as exc:
            logger.warning("Failed to shut down OpenTelemetry provider: %s", type(exc).__name__)

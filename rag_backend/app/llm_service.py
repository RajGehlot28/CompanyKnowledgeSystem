"""Configurable LLM integration (Gemini, Groq, OpenAI, or OpenAI-compatible APIs)."""

from dataclasses import dataclass
from typing import Protocol

from openai import AsyncOpenAI

from app.config import Settings
from app.exceptions import LLMServiceError
from app.logger import get_logger

logger = get_logger(__name__)

_GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
_GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1"


@dataclass(frozen=True)
class LLMResult:
    """Generated text alongside token usage reported by the provider."""

    content: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0


class LLMProvider(Protocol):
    """Minimal contract for text generation providers."""

    model_name: str

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        ...


class OpenAICompatibleLLM:
    """Async chat-completion client supporting Gemini, Groq, OpenAI, and compatible APIs."""

    def __init__(
        self,
        api_key: str,
        model_name: str = "gemini-3.5-flash-lite",
        base_url: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 1024,
        timeout_seconds: int = 30,
    ) -> None:
        if not api_key:
            raise LLMServiceError(
                "LLM API key is not configured. Set GEMINI_API_KEY or LLM_API_KEY."
            )
        self.model_name = model_name
        self.temperature = temperature
        self.max_tokens = max_tokens
        self._client = AsyncOpenAI(
            api_key=api_key,
            base_url=base_url or None,
            timeout=timeout_seconds,
        )

    async def generate_with_usage(self, system_prompt: str, user_prompt: str) -> LLMResult:
        try:
            response = await self._client.chat.completions.create(
                model=self.model_name,
                temperature=self.temperature,
                max_tokens=self.max_tokens,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            )
            content = response.choices[0].message.content if response.choices else None
            if not content or not content.strip():
                raise LLMServiceError("LLM returned an empty response.")

            usage = getattr(response, "usage", None)
            prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
            completion_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
            total_tokens = int(
                getattr(usage, "total_tokens", 0) or (prompt_tokens + completion_tokens)
            )
            return LLMResult(
                content=content.strip(),
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                total_tokens=total_tokens,
            )
        except LLMServiceError:
            raise
        except Exception as exc:
            logger.error("LLM generation failed: %s", type(exc).__name__)
            raise LLMServiceError("Failed to generate an answer from the LLM provider.") from exc

    async def generate(self, system_prompt: str, user_prompt: str) -> str:
        result = await self.generate_with_usage(system_prompt, user_prompt)
        return result.content


async def generate_with_usage(
    provider: LLMProvider,
    system_prompt: str,
    user_prompt: str,
) -> LLMResult:
    """Call any provider, reporting zero tokens if it doesn't expose usage."""
    method = getattr(provider, "generate_with_usage", None)
    if callable(method):
        return await method(system_prompt, user_prompt)
    return LLMResult(content=await provider.generate(system_prompt, user_prompt))


def create_llm_provider(
    settings: Settings,
    model_override: str | None = None,
) -> OpenAICompatibleLLM:
    """Construct the configured LLM provider from settings."""
    base_url = settings.llm_base_url or None
    if not base_url:
        if settings.llm_provider == "gemini":
            base_url = _GEMINI_DEFAULT_BASE_URL
        elif settings.llm_provider == "groq":
            base_url = _GROQ_DEFAULT_BASE_URL

    return OpenAICompatibleLLM(
        api_key=settings.llm_api_key,
        model_name=model_override or settings.llm_model,
        base_url=base_url,
        temperature=settings.llm_temperature,
        max_tokens=settings.llm_max_tokens,
        timeout_seconds=settings.llm_timeout_seconds,
    )

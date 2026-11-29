import logging
import os
import time
from typing import Any

logger = logging.getLogger(__name__)

import httpx
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI

SUPPORTED_PROVIDERS = frozenset({"ollama", "deepseek"})

# Local generation can legitimately take many minutes on CPU or a cold model load,
# so the read timeout is deliberately generous and configurable.
DEFAULT_OLLAMA_TIMEOUT = 120.0
DEFAULT_DEEPSEEK_TIMEOUT = 180.0
DEFAULT_CONNECT_TIMEOUT = 10.0
DEFAULT_MAX_RETRIES = 1
DEFAULT_MAX_TOKENS = 8192


def _env_number(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return max(0, int(float(raw)))
    except ValueError:
        return default


def model_timeout(provider: str) -> httpx.Timeout:
    """Short connect timeout with a long read timeout for slow model responses."""
    if provider == "deepseek":
        read_timeout = _env_number("DEEPSEEK_TIMEOUT", DEFAULT_DEEPSEEK_TIMEOUT)
    else:
        read_timeout = _env_number("OLLAMA_TIMEOUT", DEFAULT_OLLAMA_TIMEOUT)
    connect_timeout = _env_number("MODEL_CONNECT_TIMEOUT", DEFAULT_CONNECT_TIMEOUT)
    return httpx.Timeout(
        connect=connect_timeout,
        read=read_timeout,
        write=read_timeout,
        pool=connect_timeout,
    )


def deepseek_key_source() -> str:
    """Name of the env var that supplies the DeepSeek key, or an empty string."""
    if os.getenv("DEEPSEEK_API_KEY_CP", "").strip():
        return "DEEPSEEK_API_KEY_CP"
    if os.getenv("DEEPSEEK_API_KEY", "").strip():
        return "DEEPSEEK_API_KEY"
    return ""


def deepseek_api_key() -> str:
    """Prefer the project's *_CP variable, then the standard name."""
    return (
        os.getenv("DEEPSEEK_API_KEY_CP", "").strip()
        or os.getenv("DEEPSEEK_API_KEY", "").strip()
    )


def mask_secret(value: str) -> str:
    if not value:
        return ""
    if len(value) <= 8:
        return "****"
    return f"{value[:4]}…{value[-4:]}"


def create_model(model_name: str, provider: str = "ollama") -> ChatOpenAI:
    provider = (provider or "ollama").strip().lower()
    if provider not in SUPPORTED_PROVIDERS:
        raise ValueError(f"Unsupported model provider: {provider!r}")

    options: dict[str, Any] = {
        "model": model_name,
        "timeout": model_timeout(provider),
        "max_tokens": _env_int("MODEL_MAX_TOKENS", DEFAULT_MAX_TOKENS),
        "max_retries": _env_int("MODEL_MAX_RETRIES", DEFAULT_MAX_RETRIES),
        "temperature": 0.1,
    }

    if provider == "deepseek":
        api_key = deepseek_api_key()
        if not api_key:
            raise RuntimeError(
                "DEEPSEEK_API_KEY_CP (or DEEPSEEK_API_KEY) must be set to use the DeepSeek API"
            )
        return ChatOpenAI(
            base_url=os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
            api_key=api_key,
            **options,
        )

    return ChatOpenAI(
        base_url=os.getenv("OLLAMA_BASE_URL", "http://localhost:11434/v1"),
        api_key=os.getenv("OLLAMA_API_KEY", "ollama"),
        **options,
    )


def _explain_model_error(provider: str, exc: Exception) -> str:
    text = str(exc).strip() or type(exc).__name__
    if "timed out" in text.lower() or "timeout" in type(exc).__name__.lower():
        read_timeout = model_timeout(provider).read or 0
        env_name = "DEEPSEEK_TIMEOUT" if provider == "deepseek" else "OLLAMA_TIMEOUT"
        return (
            f"{provider} 模型请求超时（读超时 {int(read_timeout)} 秒）：{text}。"
            f"可以调大 {env_name}、减少上下文或改用更小的本地模型、"
            "或切换到线上 API。"
        )
    return text


def invoke(model: ChatOpenAI, messages: list[Any], provider: str = "ollama") -> Any:
    """Invoke a chat model with a readable error for timeouts and connection errors."""
    model_name = str(getattr(model, "model_name", "model"))
    prompt_chars = sum(
        len(str(getattr(message, "content", ""))) for message in messages
    )
    started = time.monotonic()
    logger.info(
        "LLM request: provider=%s model=%s messages=%d prompt_chars=%d",
        provider,
        model_name,
        len(messages),
        prompt_chars,
    )
    try:
        response = model.invoke(messages)
    except Exception as exc:  # noqa: BLE001 - surfaced to the caller as RuntimeError
        logger.warning(
            "LLM request failed after %.1fs: provider=%s model=%s error=%s",
            time.monotonic() - started,
            provider,
            model_name,
            exc,
        )
        raise RuntimeError(_explain_model_error(provider, exc)) from exc
    logger.info(
        "LLM response: provider=%s model=%s duration=%.1fs",
        provider,
        model_name,
        time.monotonic() - started,
    )
    return response


def estimate_tokens(text: str) -> int:
    """Rough token estimate used only when the provider returns no usage data."""
    if not text:
        return 0
    return max(1, round(len(text) / 4))


def usage_from_response(response: Any) -> dict[str, Any] | None:
    """Read prompt/completion/total tokens from a LangChain chat response."""
    usage = getattr(response, "usage_metadata", None)
    if not usage:
        metadata = getattr(response, "response_metadata", {}) or {}
        usage = metadata.get("token_usage") or metadata.get("usage") or {}
    if not isinstance(usage, dict) or not usage:
        return None

    def as_int(*keys: str) -> int:
        for key in keys:
            value = usage.get(key)
            if isinstance(value, bool):
                continue
            if isinstance(value, (int, float)) and value >= 0:
                return int(value)
            if isinstance(value, str) and value.isdigit():
                return int(value)
        return 0

    prompt_tokens = as_int("input_tokens", "prompt_tokens")
    completion_tokens = as_int("output_tokens", "completion_tokens")
    total_tokens = as_int("total_tokens")
    if not total_tokens:
        total_tokens = prompt_tokens + completion_tokens
    if not total_tokens:
        return None
    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "estimated": False,
    }


def content_text(response: Any, model_name: str = "model") -> str:
    content: Any = response.content
    if isinstance(content, str) and content:
        return content
    if isinstance(content, list):
        text = "\n".join(
            item["text"]
            for item in content
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        )
        if text:
            return text
    raise RuntimeError(f"Model {model_name!r} returned an empty response")


def invoke_with_usage(
    model: ChatOpenAI, messages: list[Any], provider: str = "ollama"
) -> tuple[Any, str, dict[str, Any]]:
    response = invoke(model, messages, provider)
    text = content_text(response, str(getattr(model, "model_name", "model")))
    usage = usage_from_response(response)
    if usage is None:
        prompt_chars = sum(
            len(str(getattr(message, "content", ""))) for message in messages
        )
        prompt_tokens = max(1, round(prompt_chars / 4)) if prompt_chars else 0
        completion_tokens = estimate_tokens(text)
        usage = {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "estimated": True,
        }
    return response, text, usage


def complete_with_usage(
    model: ChatOpenAI, system: str, user: str, provider: str = "ollama"
) -> tuple[str, dict[str, Any]]:
    response = invoke(
        model,
        [SystemMessage(content=system), HumanMessage(content=user)],
        provider=provider,
    )
    text = content_text(response, str(getattr(model, "model_name", "model")))
    usage = usage_from_response(response)
    if usage is None:
        prompt_tokens = estimate_tokens(system) + estimate_tokens(user)
        completion_tokens = estimate_tokens(text)
        usage = {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "estimated": True,
        }
    return text, usage


def complete(
    model: ChatOpenAI, system: str, user: str, provider: str = "ollama"
) -> str:
    return complete_with_usage(model, system, user, provider)[0]

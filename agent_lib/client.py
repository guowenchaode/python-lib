import os
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI


def create_model(model_name: str, provider: str = "ollama") -> ChatOpenAI:
    if provider == "deepseek":
        api_key = os.getenv("DEEPSEEK_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("DEEPSEEK_API_KEY must be set to use the DeepSeek API")
        return ChatOpenAI(
            model=model_name,
            base_url=os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
            api_key=api_key,
            timeout=float(os.getenv("DEEPSEEK_TIMEOUT", "120")),
            max_tokens=768,
            max_retries=0,
            temperature=0.1,
        )
    if provider != "ollama":
        raise ValueError(f"Unsupported model provider: {provider}")

    return ChatOpenAI(
        model=model_name,
        base_url=os.getenv("OLLAMA_BASE_URL", "http://localhost:11434/v1"),
        api_key=os.getenv("OLLAMA_API_KEY", "ollama"),
        timeout=float(os.getenv("OLLAMA_TIMEOUT", "120")),
        max_tokens=768,
        max_retries=0,
        temperature=0.1,
    )


def complete(model: ChatOpenAI, system: str, user: str) -> str:
    response = model.invoke(
        [SystemMessage(content=system), HumanMessage(content=user)]
    )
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
    raise RuntimeError(f"Model {model.model_name!r} returned an empty response")

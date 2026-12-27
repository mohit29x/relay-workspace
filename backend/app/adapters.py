import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import quote

import httpx


class ProviderError(Exception):
    def __init__(self, message, *, retryable=False, cooldown=0, disables=False):
        super().__init__(message)
        self.retryable = retryable
        self.cooldown = cooldown
        self.disables = disables


@dataclass
class Chunk:
    text: str = ""
    input_tokens: int | None = None
    output_tokens: int | None = None
    done: bool = False
    load_ms: int = 0
    limited: bool = False


def retry_delay(value):
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        try:
            seconds = int((parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            seconds = 30
    return max(1, min(seconds, 3600))


def check_response(response):
    status = response.status_code
    if status < 400:
        return
    if status in (401, 403):
        raise ProviderError("The provider refused the credentials or access.", disables=True)
    if status == 429:
        raise ProviderError("The provider is rate limited.", cooldown=retry_delay(response.headers.get("retry-after")))
    if status >= 500 or status in (408, 425):
        raise ProviderError("The provider is temporarily unavailable.", retryable=True)
    if status == 404:
        raise ProviderError("The provider could not find the requested model or endpoint.")
    raise ProviderError(f"The provider rejected the request (HTTP {status}).")


async def sse_data(response):
    data = []
    async for line in response.aiter_lines():
        if not line:
            if data:
                yield "\n".join(data)
                data.clear()
        elif line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
    if data:
        yield "\n".join(data)


class Adapter:
    model_path = "/models"

    def __init__(self, client, key, base_url):
        self.client = client
        self.key = key
        self.base_url = base_url

    @property
    def headers(self):
        return {}

    def model_ids(self, body):
        if not isinstance(body, dict) or not isinstance(body.get("data", []), list):
            raise ProviderError("The provider returned an invalid model list.", retryable=True)
        return [model["id"] for model in body.get("data", []) if isinstance(model, dict) and isinstance(model.get("id"), str)]

    async def check(self):
        response = await self.client.get(
            self.base_url + self.model_path, headers=self.headers, timeout=10,
        )
        check_response(response)
        return self.model_ids(response.json())

    async def events(self, path, body, ndjson=False):
        async with self.client.stream(
            "POST", self.base_url + path, json=body, headers=self.headers
        ) as response:
            check_response(response)
            lines = response.aiter_lines() if ndjson else sse_data(response)
            async for line in lines:
                if line:
                    if line == "[DONE]":
                        yield None
                    else:
                        event = json.loads(line)
                        if not isinstance(event, dict):
                            raise ProviderError("The provider returned an invalid streaming event.", retryable=True)
                        yield event


class OpenAI(Adapter):
    @property
    def headers(self):
        return {"Authorization": f"Bearer {self.key}"}

    async def stream(self, model, context, max_output):
        role = "developer" if model.startswith(("gpt-5", "gpt-6")) or (
            re.match(r"^o[1-9]", model) and not model.startswith(("o1-mini", "o1-preview"))
        ) else "system"
        async for event in self.events("/chat/completions", {
            "model": model,
            "messages": [{"role": role, "content": context.system}, *context.messages],
            "stream": True, "stream_options": {"include_usage": True},
            "max_completion_tokens": max_output,
        }):
            if event is None:
                yield Chunk(done=True)
                return
            if event.get("error"):
                raise ProviderError("OpenAI returned a streaming error.", retryable=True)
            choices = event.get("choices", [])
            usage = event.get("usage") or {}
            yield Chunk(
                (choices[0].get("delta", {}).get("content") or "") if choices else "",
                usage.get("prompt_tokens"), usage.get("completion_tokens"),
            )


class Anthropic(Adapter):
    @property
    def headers(self):
        return {"x-api-key": self.key, "anthropic-version": "2023-06-01"}

    async def stream(self, model, context, max_output):
        async for event in self.events("/messages", {
            "model": model, "system": context.system, "messages": context.messages,
            "stream": True, "max_tokens": max_output,
        }):
            kind = event["type"]
            if kind == "message_start":
                usage = event["message"].get("usage", {})
                inputs = sum(usage.get(field, 0) for field in
                             ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
                yield Chunk(input_tokens=inputs, output_tokens=usage.get("output_tokens"))
            elif kind == "content_block_delta" and event["delta"]["type"] == "text_delta":
                yield Chunk(event["delta"]["text"])
            elif kind == "message_delta":
                yield Chunk(output_tokens=event.get("usage", {}).get("output_tokens"))
            elif kind == "message_stop":
                yield Chunk(done=True)
                return
            elif kind == "error":
                code = event.get("error", {}).get("type")
                raise ProviderError("Anthropic returned a streaming error.",
                                    retryable=code in {"overloaded_error", "api_error"},
                                    cooldown=30 if code == "rate_limit_error" else 0)


class Gemini(Adapter):
    model_path = "/models?pageSize=1000"

    @property
    def headers(self):
        return {"x-goog-api-key": self.key}

    def model_ids(self, body):
        if not isinstance(body, dict) or not isinstance(body.get("models", []), list):
            raise ProviderError("The provider returned an invalid model list.", retryable=True)
        return [entry["name"].removeprefix("models/") for entry in body.get("models", [])
                if isinstance(entry, dict) and isinstance(entry.get("name"), str)
                and "generateContent" in entry.get("supportedGenerationMethods", [])]

    async def stream(self, model, context, max_output):
        contents = [
            {"role": "model" if message["role"] == "assistant" else "user",
             "parts": [{"text": message["content"]}]}
            for message in context.messages
        ]
        finished = False
        async for event in self.events(
            f"/models/{quote(model.removeprefix('models/'), safe='')}:streamGenerateContent?alt=sse",
            {"contents": contents, "systemInstruction": {"parts": [{"text": context.system}]},
             "generationConfig": {"maxOutputTokens": max_output}},
        ):
            if event.get("error"):
                raise ProviderError("Gemini returned a streaming error.", retryable=True)
            if event.get("promptFeedback", {}).get("blockReason"):
                raise ProviderError("Gemini declined this prompt.")
            candidates = event.get("candidates", [])
            candidate = candidates[0] if candidates else {}
            if candidate.get("finishReason"):
                finished = True
            parts = candidate.get("content", {}).get("parts", [])
            usage = event.get("usageMetadata", {})
            output = usage.get("candidatesTokenCount")
            if output is not None or "thoughtsTokenCount" in usage:
                output = (output or 0) + usage.get("thoughtsTokenCount", 0)
            yield Chunk("".join(part.get("text", "") for part in parts if not part.get("thought")),
                        usage.get("promptTokenCount"), output)
        if finished:
            yield Chunk(done=True)


class Ollama(Adapter):
    model_path = "/api/tags"

    def model_ids(self, body):
        if not isinstance(body, dict) or not isinstance(body.get("models", []), list):
            raise ProviderError("The provider returned an invalid model list.", retryable=True)
        return [entry["name"] for entry in body.get("models", [])
                if isinstance(entry, dict) and isinstance(entry.get("name"), str)]

    async def stream(self, model, context, max_output):
        async for event in self.events("/api/chat", {
            "model": model, "stream": True,
            "messages": [{"role": "system", "content": context.system}, *context.messages],
            "options": {"num_predict": max_output, "num_ctx": context.window},
        }, ndjson=True):
            if event.get("error"):
                raise ProviderError("Ollama could not generate with this model.")
            yield Chunk(event.get("message", {}).get("content", ""),
                        event.get("prompt_eval_count"), event.get("eval_count"), event.get("done", False),
                        load_ms=round((event.get("load_duration") or 0) / 1_000_000),
                        limited=event.get("done_reason") == "length")


def make_adapter(http, settings, cipher, provider):
    kind = provider["kind"]
    encrypted = provider.get("secret")
    key = cipher.decrypt(encrypted.encode()).decode() if encrypted else None
    adapter, url = {
        "openai": (OpenAI, "https://api.openai.com/v1"),
        "anthropic": (Anthropic, "https://api.anthropic.com/v1"),
        "gemini": (Gemini, "https://generativelanguage.googleapis.com/v1beta"),
        "ollama": (Ollama, settings.ollama_base_url),
    }[kind]
    return adapter(http, key, url)

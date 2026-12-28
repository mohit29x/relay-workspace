from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
ModelID = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=150, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$"
)]
ProviderKind = Literal["openai", "anthropic", "gemini", "ollama"]
BROWSER_MODELS = {
    "gemma-3-270m": "Gemma 3 270M",
    "qwen3-0.6b": "Qwen3 0.6B",
    "qwen2.5-1.5b": "Qwen2.5 1.5B",
    "qwen2.5-coder-1.5b": "Qwen2.5 Coder 1.5B",
}
REPLY_LIMITS = {"quick": 128, "standard": 512, "detailed": 1024}


class Input(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    @field_validator("*")
    @classmethod
    def text_without_nulls(cls, value):
        if isinstance(value, str) and "\0" in value:
            raise ValueError("Text cannot contain a null character.")
        return value


class Login(Input):
    email: Annotated[str, StringConstraints(min_length=3, max_length=254)]
    password: Annotated[str, StringConstraints(min_length=1, max_length=256)]

    @field_validator("email")
    @classmethod
    def email_shape(cls, value):
        local, separator, domain = value.lower().partition("@")
        if not (separator and local and "." in domain and not any(c.isspace() for c in value)
                and "@" not in domain and not domain.startswith(".") and not domain.endswith(".")):
            raise ValueError("Enter a valid email address.")
        return value.lower()

    model_config = ConfigDict(extra="forbid")


class Register(Login):
    name: Name
    password: Annotated[str, StringConstraints(min_length=12, max_length=256)]


class Preferences(Input):
    name: Name
    memory_enabled: bool
    learn_memories: bool
    auto_route: bool
    allow_fallback: bool
    local_models_only: bool | None = None


class ProjectInput(Input):
    name: Name
    description: str = Field(default="", max_length=2000)
    instructions: str = Field(default="", max_length=6000)
    preferred_model: str = Field(default="", max_length=150)


class ConversationInput(Input):
    title: Name = "New conversation"
    project_id: UUID | None = None


class Rename(Input):
    title: Name


class BranchInput(Input):
    message_id: UUID


class PromptTemplateInput(Input):
    title: Name
    content: str = Field(min_length=1, max_length=6000)


class ModelConfig(Input):
    id: ModelID
    context_window: int = Field(default=16384, ge=4096, le=2_000_000)
    max_output: int = Field(default=2048, ge=64, le=32_768)
    input_price: float | None = Field(default=None, ge=0, le=10_000)
    output_price: float | None = Field(default=None, ge=0, le=10_000)

    @model_validator(mode="after")
    def validate_budget(self):
        if self.max_output > self.context_window // 2:
            raise ValueError("Maximum output must fit within half the context window.")
        return self


class ProviderInput(Input):
    kind: ProviderKind
    name: Name
    api_key: str | None = Field(default=None, min_length=1, max_length=8192)
    enabled: bool = True
    priority: int = Field(default=10, ge=1, le=1000)
    requests_per_minute: int = Field(default=0, ge=0, le=100_000)
    models: list[ModelConfig] = Field(max_length=30, min_length=1)

    @field_validator("api_key")
    @classmethod
    def key_ascii(cls, value):
        if value and (not value.isascii() or not value.isprintable() or " " in value):
            raise ValueError("API keys must contain printable ASCII without spaces.")
        return value

    @field_validator("models")
    @classmethod
    def unique_models(cls, value):
        if len({item.id for item in value}) != len(value):
            raise ValueError("Model IDs must be unique.")
        return value


class MemoryContent(Input):
    title: Name
    content: Annotated[str, StringConstraints(min_length=1, max_length=4000)]
    category: Literal["preference", "fact", "instruction", "decision"] = "fact"


class MemoryInput(MemoryContent):
    project_id: UUID | None = None


class TurnInput(Input):
    reply_length: Literal["quick", "standard", "detailed"] | None = None
    action: Literal["send", "regenerate", "edit"] = "send"
    content: str = Field(default="", max_length=24000)
    message_id: UUID | None = None
    document_ids: list[UUID] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def validate_action(self):
        if self.action == "send" and not (self.content or self.document_ids):
            raise ValueError("Enter a message or attach a document.")
        if self.action == "edit" and not (self.message_id and self.content):
            raise ValueError("An edited message needs an ID and text.")
        if self.action == "regenerate" and not self.message_id:
            raise ValueError("A response ID is required to regenerate.")
        return self


class GenerateInput(TurnInput):
    automatic: bool = True
    provider_id: UUID | None = None
    model: ModelID | None = None

    @model_validator(mode="after")
    def validate_selection(self):
        if not self.automatic and not (self.provider_id and self.model):
            raise ValueError("Choose a provider and model or enable automatic routing.")
        if self.automatic and (self.provider_id or self.model):
            raise ValueError("Turn off automatic routing to select a specific provider and model.")
        return self


class BrowserTurnInput(TurnInput):
    device: Literal["wasm", "webgpu", "ollama", "pc"] = "wasm"
    model: ModelID = "gemma-3-270m"

    @property
    def requires_webgpu(self) -> bool:
        return self.model in ("qwen2.5-1.5b", "qwen2.5-coder-1.5b")

    @model_validator(mode="after")
    def validate_browser_device(self):
        if self.device in ("ollama", "pc"):
            if "model" not in self.model_fields_set or "/" in self.model or self.model.lower().endswith(("-cloud", ":cloud")):
                raise ValueError("Choose an installed local Ollama model.")
            return self
        if self.model not in BROWSER_MODELS:
            raise ValueError("Choose a supported browser model.")
        if self.device != "webgpu" and self.requires_webgpu:
            raise ValueError("This browser model requires WebGPU.")
        return self


class NewBrowserTurnInput(BrowserTurnInput):
    project_id: UUID | None = None
    action: Literal["send"] = "send"
    message_id: None = None
    document_ids: list[UUID] = Field(default_factory=list, max_length=0)


class ReplyTiming(Input):
    load_ms: int = Field(ge=0, le=3_600_000)
    prepare_ms: int = Field(ge=0, le=3_600_000)
    generate_ms: int = Field(ge=0, le=3_600_000)
    limited: bool = False


class ComparisonInput(Input):
    id: UUID
    conversation_id: UUID | None = None
    project_id: UUID | None = None
    prompt: str = Field(min_length=1, max_length=4000)
    answer: str = Field(min_length=1, max_length=40000)
    source: Literal["browser", "ollama"]
    model: ModelID
    timing: ReplyTiming

    @model_validator(mode="after")
    def validate_choice(self):
        if self.conversation_id and self.project_id:
            raise ValueError("Choose an existing conversation or a project for a new chat.")
        if self.source == "browser" and self.model not in BROWSER_MODELS:
            raise ValueError("Choose a supported browser model.")
        if self.source == "ollama" and ("/" in self.model or self.model.lower().endswith(("-cloud", ":cloud"))):
            raise ValueError("Choose an installed local model.")
        return self


class BrowserReplyInput(Input):
    timing: ReplyTiming | None = None
    content: str = Field(default="", max_length=40000)
    status: Literal["complete", "stopped", "interrupted"]

    @model_validator(mode="after")
    def validate_reply(self):
        if self.status == "complete" and not self.content:
            raise ValueError("A completed response needs text.")
        return self

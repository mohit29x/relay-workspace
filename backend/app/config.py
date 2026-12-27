import os
from dataclasses import dataclass

from psycopg.conninfo import make_conninfo


@dataclass(frozen=True)
class Settings:
    database_url: str
    credential_key: str
    redis_url: str | None = None
    cookie_secure: bool = False
    origins: tuple[str, ...] = ("http://localhost:3000", "http://127.0.0.1:3000")
    ollama_base_url: str | None = "http://127.0.0.1:11434"
    embedding_cache: str = ".local/embeddings"
    db_pool_size: int = 8
    allow_registration: bool = True
    max_upload_mib: int = 10
    generation_timeout: int = 480
    use_database_rate_limits: bool = False
    trust_proxy_headers: bool = False

    @classmethod
    def from_env(cls):
        hosted = os.getenv("VERCEL") == "1"
        ollama_url = os.getenv("OLLAMA_BASE_URL", "" if hosted else cls.ollama_base_url)
        return cls(
            database_url=os.getenv("DATABASE_URL") or make_conninfo(
                host=os.environ["PGHOST"], dbname=os.environ["PGDATABASE"],
                user=os.environ["PGUSER"], password=os.environ["PGPASSWORD"],
            ),
            credential_key=os.environ["CREDENTIAL_KEY"],
            redis_url=os.getenv("REDIS_URL") or os.getenv("KV_URL"),
            cookie_secure=os.getenv("COOKIE_SECURE", "true" if hosted else "false").lower() == "true",
            origins=tuple(item.strip().rstrip("/") for item in os.getenv(
                "WORKSPACE_ORIGINS", ",".join(cls.origins)
            ).split(",") if item.strip()),
            ollama_base_url=(ollama_url or "").strip().rstrip("/") or None,
            embedding_cache=os.getenv("EMBEDDING_CACHE", "/tmp/relay-embeddings" if hosted else cls.embedding_cache),
            db_pool_size=int(os.getenv("DB_POOL_SIZE", 2 if hosted else cls.db_pool_size)),
            allow_registration=os.getenv("ALLOW_REGISTRATION", "true").lower() == "true",
            max_upload_mib=4 if hosted else cls.max_upload_mib,
            generation_timeout=220 if hosted else cls.generation_timeout,
            use_database_rate_limits=hosted,
            trust_proxy_headers=os.getenv("TRUST_PROXY_HEADERS", "true" if hosted else "false").lower() == "true",
        )

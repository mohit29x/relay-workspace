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
    ollama_base_url: str = "http://127.0.0.1:11434"
    embedding_cache: str = ".local/embeddings"
    db_pool_size: int = 8
    allow_registration: bool = True

    @classmethod
    def from_env(cls):
        return cls(
            database_url=os.getenv("DATABASE_URL") or make_conninfo(
                host=os.environ["PGHOST"], dbname=os.environ["PGDATABASE"],
                user=os.environ["PGUSER"], password=os.environ["PGPASSWORD"],
            ),
            credential_key=os.environ["CREDENTIAL_KEY"],
            redis_url=os.getenv("REDIS_URL") or None,
            cookie_secure=os.getenv("COOKIE_SECURE", "false").lower() == "true",
            origins=tuple(item.strip().rstrip("/") for item in os.getenv(
                "WORKSPACE_ORIGINS", ",".join(cls.origins)
            ).split(",") if item.strip()),
            ollama_base_url=os.getenv("OLLAMA_BASE_URL", cls.ollama_base_url).rstrip("/"),
            embedding_cache=os.getenv("EMBEDDING_CACHE", cls.embedding_cache),
            db_pool_size=int(os.getenv("DB_POOL_SIZE", cls.db_pool_size)),
            allow_registration=os.getenv("ALLOW_REGISTRATION", "true").lower() == "true",
        )

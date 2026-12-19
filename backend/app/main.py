import asyncio
from contextlib import asynccontextmanager

import httpx
from cryptography.fernet import Fernet
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.responses import JSONResponse

from . import auth, chat, external, providers, workspace
from .config import Settings
from .db import make_pool, migrate
from .limits import Limits
from .memory import Embedder


class RequestGuard:
    def __init__(self, app, origins):
        self.app = app
        self.origins = origins

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def secure_send(message):
            if message["type"] == "http.response.start":
                headers = message["headers"]
                if not any(key == b"cache-control" for key, _ in headers):
                    headers.append((b"cache-control", b"no-store"))
                headers.extend([(b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer")])
            await send(message)

        if scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            await self.app(scope, receive, secure_send)
            return
        headers = dict(scope["headers"])
        origin = headers.get(b"origin", b"").decode("latin1").rstrip("/")
        if (headers.get(b"x-workspace-request") != b"1" or origin and origin not in self.origins
                or headers.get(b"sec-fetch-site") == b"cross-site"):
            await JSONResponse({"detail": "Request origin could not be verified."}, 403)(scope, receive, secure_send)
            return
        upload = scope["method"] == "POST" and scope["path"].rstrip("/") == "/api/documents"
        limit = 11 * 1024 * 1024 if upload and headers.get(b"content-type", b"").startswith(b"multipart/form-data") else 256 * 1024
        data = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            data.extend(message.get("body", b""))
            if len(data) > limit:
                await JSONResponse({"detail": "Request exceeds the upload limit."}, 413)(scope, receive, secure_send)
                return
            if not message.get("more_body", False):
                break
        received = False

        async def replay():
            nonlocal received
            if received:
                return await receive()
            received = True
            return {"type": "http.request", "body": bytes(data), "more_body": False}

        await self.app(scope, replay, secure_send)


def create_app(settings=None, *, embedder=None, transport=None):
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app):
        state = app.state
        state.settings = settings
        state.cipher = Fernet(settings.credential_key)
        state.db = make_pool(settings)
        state.limits = Limits(settings.redis_url, pool=state.db if settings.use_database_rate_limits else None)
        state.embedder = embedder or Embedder(settings.embedding_cache)
        state.jobs = set()
        state.document_slots = asyncio.Semaphore(2)
        timeout = httpx.Timeout(75, connect=10, write=20, pool=10)
        try:
            await state.db.open(wait=True, timeout=20)
            await migrate(state.db)
            if state.limits.redis:
                await state.limits.redis.ping()
            async with httpx.AsyncClient(timeout=timeout, transport=transport, trust_env=False) as state.http:
                try:
                    yield
                finally:
                    jobs = tuple(state.jobs)
                    for job in jobs:
                        job.cancel()
                    await asyncio.gather(*jobs, return_exceptions=True)
        finally:
            await state.db.close()
            if state.limits.redis:
                await state.limits.redis.aclose()

    app = FastAPI(title="Relay Workspace", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(RequestGuard, origins=settings.origins)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError):
        details = [{"loc": error["loc"], "msg": error["msg"], "type": error["type"]} for error in exc.errors()]
        return JSONResponse({"detail": details}, 422)

    @app.get("/api/health", include_in_schema=False)
    async def health(request: Request):
        async with request.app.state.db.connection() as conn:
            await conn.execute("SELECT 1")
        if request.app.state.limits.redis:
            await request.app.state.limits.redis.ping()
        return {"status": "ok"}

    for router in (auth.router, providers.router, workspace.router, chat.router, external.router):
        app.include_router(router)
    return app

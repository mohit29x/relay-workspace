import asyncio
from contextlib import asynccontextmanager
from http.cookies import SimpleCookie

import httpx
from cryptography.fernet import Fernet
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.responses import JSONResponse

from . import auth, chat, external, pc, providers, workspace
from .config import Settings
from .db import make_pool, migrate, one
from .limits import Limits
from .memory import Embedder


def _header_values(scope, name: bytes) -> list[str]:
    return [value.decode("latin1") for key, value in scope["headers"] if key == name]


def _extract_session_cookie(cookie_headers: list[str]) -> str:
    for header in cookie_headers:
        jar = SimpleCookie()
        try:
            jar.load(header)
        except Exception:
            continue
        morsel = jar.get(auth.COOKIE)
        if morsel:
            return morsel.value
    return ""


class RequestGuard:
    def __init__(self, app, origins, *, max_upload_mib: int = 10, cookie_secure: bool = False):
        self.app = app
        self.origins = origins
        self.upload_limit = (max_upload_mib + 1) * 1024 * 1024
        self.cookie_secure = cookie_secure

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def secure_send(message):
            if message["type"] == "http.response.start":
                headers = message["headers"]
                if not any(key == b"cache-control" for key, _ in headers):
                    headers.append((b"cache-control", b"no-store"))
                headers.extend([
                    (b"x-content-type-options", b"nosniff"),
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"no-referrer"),
                ])
                if self.cookie_secure:
                    headers.append((b"strict-transport-security", b"max-age=31536000; includeSubDomains"))
            await send(message)

        if scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            await self.app(scope, receive, secure_send)
            return

        workspace_headers = _header_values(scope, b"x-workspace-request")
        origin_headers = _header_values(scope, b"origin")
        fetch_site_headers = _header_values(scope, b"sec-fetch-site")
        if (len(workspace_headers) != 1 or workspace_headers[0] != "1"
                or len(origin_headers) > 1 or len(fetch_site_headers) > 1
                or (origin_headers and origin_headers[0].rstrip("/") not in self.origins)
                or (fetch_site_headers and fetch_site_headers[0].lower() == "cross-site")):
            await JSONResponse({"detail": "Request origin could not be verified."}, 403)(scope, receive, secure_send)
            return

        content_types = _header_values(scope, b"content-type")
        is_multipart = len(content_types) == 1 and content_types[0].lstrip().lower().startswith("multipart/form-data")
        upload = scope["method"] == "POST" and scope["path"].rstrip("/") == "/api/documents" and is_multipart

        # Authenticate document uploads before buffering a large multipart body in memory.
        if upload:
            token = _extract_session_cookie(_header_values(scope, b"cookie"))
            if not token or len(token) > 128:
                await JSONResponse({"detail": "Sign in to continue."}, 401)(scope, receive, secure_send)
                return
            state = scope.get("app").state if scope.get("app") is not None else None
            if state is not None and hasattr(state, "db"):
                async with state.db.connection() as conn:
                    valid = await one(
                        conn,
                        "SELECT 1 FROM sessions WHERE token_hash = %s AND expires_at > now()",
                        (auth.digest(token),),
                    )
                if not valid:
                    await JSONResponse({"detail": "Your session has expired. Sign in again."}, 401)(scope, receive, secure_send)
                    return

        limit = self.upload_limit if upload else 256 * 1024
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
    app.add_middleware(
        RequestGuard,
        origins=settings.origins,
        max_upload_mib=settings.max_upload_mib,
        cookie_secure=settings.cookie_secure,
    )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError):
        details = [{"loc": error["loc"], "msg": error["msg"], "type": error["type"]} for error in exc.errors()]
        return JSONResponse({"detail": details}, 422)

    @app.get("/api/health", include_in_schema=False)
    async def health(request: Request):
        ip = auth.client_ip(request)
        if not await request.app.state.limits.take(f"health:{ip}", 120, 60):
            return JSONResponse({"detail": "Too many health checks."}, 429)
        async with request.app.state.db.connection() as conn:
            await conn.execute("SELECT 1")
        if request.app.state.limits.redis:
            await request.app.state.limits.redis.ping()
        return {"status": "ok"}

    for router in (auth.router, providers.router, workspace.router, chat.router, external.router, pc.router):
        app.include_router(router)
    return app

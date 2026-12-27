import asyncio
import hashlib
import ipaddress
import secrets
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg.errors import UniqueViolation

from .db import one
from .models import Login, Preferences, Register

router = APIRouter(prefix="/api/auth")
COOKIE = "relay_session"
SESSION_AGE = 60 * 60 * 24 * 14
PUBLIC = "id, email, name, memory_enabled, learn_memories, auto_route, allow_fallback, local_models_only"
hasher = PasswordHasher()
DUMMY_HASH = hasher.hash(secrets.token_urlsafe(32))


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


async def current_user(request: Request):
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        raise HTTPException(401, "Sign in to continue.")
    async with request.app.state.db.connection() as conn:
        user = await one(conn, f"""
            SELECT {PUBLIC} FROM users WHERE id = (
                SELECT user_id FROM sessions WHERE token_hash = %s AND expires_at > now()
            )
        """, (digest(token),))
    if not user:
        raise HTTPException(401, "Your session has expired. Sign in again.")
    return user


def client_ip(request: Request) -> str:
    if request.app.state.settings.trust_proxy_headers:
        real_ip = request.headers.get("x-real-ip", "").strip()
        if real_ip:
            try:
                return str(ipaddress.ip_address(real_ip))
            except ValueError:
                pass
        forwarded = request.headers.get("x-forwarded-for", "")
        for candidate in reversed([part.strip() for part in forwarded.split(",") if part.strip()]):
            try:
                return str(ipaddress.ip_address(candidate))
            except ValueError:
                continue
    return request.client.host if request.client else "unknown"


async def auth_limit(request, operation, email):
    limiter = request.app.state.limits
    ip = client_ip(request)
    if not await limiter.take(f"auth:{operation}:ip:{ip}", 60, 300):
        raise HTTPException(429, "Too many attempts. Try again in a few minutes.")
    if not await limiter.take(f"auth:{operation}:email:{digest(email)}", 12, 300):
        raise HTTPException(429, "Too many attempts. Try again in a few minutes.")


async def create_session(conn, request, response, user_id):
    token = secrets.token_urlsafe(32)
    previous = request.cookies.get(COOKIE)
    if previous and len(previous) <= 128:
        await conn.execute("DELETE FROM sessions WHERE token_hash = %s", (digest(previous),))
    await conn.execute("DELETE FROM sessions WHERE expires_at <= now()")
    await conn.execute(
        "INSERT INTO sessions VALUES (%s, %s, %s)",
        (digest(token), user_id, datetime.now(timezone.utc) + timedelta(seconds=SESSION_AGE)),
    )
    response.set_cookie(COOKIE, token, max_age=SESSION_AGE, httponly=True,
                        secure=request.app.state.settings.cookie_secure, samesite="lax", path="/")


@router.get("/config")
async def auth_config(request: Request):
    settings = request.app.state.settings
    return {"allow_registration": settings.allow_registration, "max_upload_mib": settings.max_upload_mib,
            "ollama_configured": bool(settings.ollama_base_url)}


@router.post("/register", status_code=201)
async def register(data: Register, request: Request, response: Response):
    if not request.app.state.settings.allow_registration:
        raise HTTPException(403, "Account registration is disabled.")
    await auth_limit(request, "register", data.email)
    hashed = await asyncio.to_thread(hasher.hash, data.password)
    try:
        async with request.app.state.db.connection() as conn:
            user = await one(conn, f"""
                INSERT INTO users (id, email, name, password_hash) VALUES (%s, %s, %s, %s)
                RETURNING {PUBLIC}
            """, (uuid4(), data.email, data.name, hashed))
            await create_session(conn, request, response, user["id"])
    except UniqueViolation:
        raise HTTPException(409, "An account already exists for this email.") from None
    return user


@router.post("/login")
async def login(data: Login, request: Request, response: Response):
    await auth_limit(request, "login", data.email)
    async with request.app.state.db.connection() as conn:
        record = await one(conn, "SELECT id, password_hash FROM users WHERE email = %s", (data.email,))
    hashed = record["password_hash"] if record else DUMMY_HASH
    try:
        await asyncio.to_thread(hasher.verify, hashed, data.password)
    except VerificationError:
        raise HTTPException(401, "Email or password is incorrect.") from None
    if not record:
        raise HTTPException(401, "Email or password is incorrect.")
    async with request.app.state.db.connection() as conn:
        if hasher.check_needs_rehash(hashed):
            upgraded = await asyncio.to_thread(hasher.hash, data.password)
            await conn.execute("UPDATE users SET password_hash = %s WHERE id = %s AND password_hash = %s",
                               (upgraded, record["id"], hashed))
        user = await one(conn, f"SELECT {PUBLIC} FROM users WHERE id = %s", (record["id"],))
        await create_session(conn, request, response, user["id"])
    return user


@router.post("/logout", status_code=204)
async def logout(request: Request):
    token = request.cookies.get(COOKIE, "")
    if token and len(token) <= 128:
        async with request.app.state.db.connection() as conn:
            await conn.execute("DELETE FROM sessions WHERE token_hash = %s", (digest(token),))
    response = Response(status_code=204)
    response.delete_cookie(COOKIE, path="/", httponly=True, samesite="lax",
                           secure=request.app.state.settings.cookie_secure)
    return response


@router.get("/me")
async def me(user=Depends(current_user)):
    return user


@router.patch("/me")
async def update_me(data: Preferences, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await one(conn, f"""
            UPDATE users SET name = %s, memory_enabled = %s, learn_memories = %s,
                auto_route = %s, allow_fallback = %s, local_models_only = coalesce(%s, local_models_only)
                WHERE id = %s RETURNING {PUBLIC}
        """, (data.name, data.memory_enabled, data.learn_memories,
              data.auto_route, data.allow_fallback, data.local_models_only, user["id"]))

"""Outbound Ollama connector. Its credentials grant access only to queued inference jobs."""
import json
import secrets
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.types.json import Jsonb
from pydantic import Field

from .auth import client_ip, current_user, digest
from .db import one
from .models import Input, ModelID

router = APIRouter(prefix="/api/pc")
PC_PROVIDER = "Ollama on my PC"


class Models(Input):
    models: list[ModelID] = Field(min_length=1, max_length=100)


class Result(Input):
    content: str = Field(default="", max_length=40000)
    load_ms: int = Field(default=0, ge=0, le=180000)
    limited: bool = False


def bearer(request: Request):
    value = request.headers.get("authorization", "")
    if not value.startswith("Bearer ") or len(value) != 50:
        raise HTTPException(401, "Invalid PC credential.")
    return digest(value[7:])


@router.get("")
async def status(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await one(conn, """
            SELECT models, seen_at > now() - interval '30 seconds' AS online
            FROM pc_links WHERE user_id = %s AND token_hash IS NOT NULL
        """, (user["id"],))


@router.post("/pair")
async def pair(request: Request, user=Depends(current_user)):
    state = request.app.state
    if not await state.limits.take(f"pc-pair:{user['id']}", 5, 300):
        raise HTTPException(429, "Wait a few minutes before requesting another code.")
    code = secrets.token_urlsafe(32)
    async with state.db.connection() as conn:
        row = await one(conn, """
            INSERT INTO pc_links (user_id, code_hash, code_expires)
            VALUES (%s, %s, now() + interval '5 minutes')
            ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, code_expires = EXCLUDED.code_expires
            WHERE pc_links.token_hash IS NULL RETURNING user_id
        """, (user["id"], digest(code)))
        if not row:
            raise HTTPException(409, "Unpair your existing PC first.")
    return {"code": code}


@router.post("/connect")
async def connect(data: Models, request: Request):
    state = request.app.state
    if not await state.limits.take(f"pc-connect:{client_ip(request)}", 20, 300):
        raise HTTPException(429, "Try again in a few minutes.")
    if any("/" in name or name.lower().endswith((":cloud", "-cloud")) for name in data.models):
        raise HTTPException(422, "Only installed local models are allowed.")
    token = secrets.token_urlsafe(32)
    async with state.db.connection() as conn:
        row = await one(conn, """
            UPDATE pc_links SET code_hash = NULL, code_expires = NULL, token_hash = %s, models = %s, seen_at = now()
            WHERE code_hash = %s AND code_expires > now() AND token_hash IS NULL RETURNING user_id
        """, (digest(token), Jsonb(list(dict.fromkeys(data.models))), bearer(request)))
        if not row:
            raise HTTPException(401, "The pairing code is invalid, expired or already used.")
    return {"token": token}


@router.delete("", status_code=204)
async def unpair(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        # Release pending turns even if the requesting browser was closed.
        await conn.execute("""
            UPDATE conversations SET generation_id = NULL, generation_started = NULL, stop_requested = false
            WHERE user_id = %s AND generation_id IN (SELECT id FROM pc_jobs WHERE user_id = %s)
        """, (user["id"], user["id"]))
        await conn.execute("""
            UPDATE browser_generations SET status = 'interrupted', sources = '[]'::jsonb
            WHERE id IN (SELECT id FROM pc_jobs WHERE user_id = %s) AND status = 'pending'
        """, (user["id"],))
        await conn.execute("DELETE FROM pc_links WHERE user_id = %s", (user["id"],))


async def require_online(conn, user_id, model):
    link = await one(conn, """
        SELECT token_hash FROM pc_links WHERE user_id = %s AND models ? %s
            AND seen_at > now() - interval '30 seconds' FOR UPDATE
    """, (user_id, model))
    if not link:
        raise HTTPException(409, "Your PC is offline or this model is unavailable. Check the PC connector.")
    return link["token_hash"]


async def queue(conn, cipher, user_id, generation_id, model, context, limit, link):
    if await require_online(conn, user_id, model) != link:
        raise HTTPException(409, "The paired PC changed. Send the message again.")
    messages = list(context.messages)
    if context.system.strip():
        messages.insert(0, {"role": "system", "content": context.system.strip()})
    payload = cipher.encrypt(json.dumps({"model": model, "messages": messages, "limit": limit}).encode())
    await conn.execute("INSERT INTO pc_jobs (id, user_id, payload) VALUES (%s, %s, %s)",
                       (generation_id, user_id, payload))


@router.post("/poll")
async def poll(request: Request, active: UUID | None = None):
    state = request.app.state
    async with state.db.connection() as conn:
        link = await one(conn, """
            UPDATE pc_links SET seen_at = now() WHERE token_hash = %s AND seen_at > now() - interval '1 day'
            RETURNING user_id
        """, (bearer(request),))
        if not link:
            raise HTTPException(401, "PC connection expired or revoked.")
        owner = link["user_id"]
        await conn.execute("DELETE FROM pc_jobs WHERE user_id = %s AND expires_at < now()", (owner,))
        if active:
            job = await one(conn, "SELECT id FROM pc_jobs WHERE id = %s AND user_id = %s", (active, owner))
            return {"active": bool(job)}
        job = await one(conn, """
            SELECT id, payload FROM pc_jobs WHERE user_id = %s AND payload IS NOT NULL
            ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
        """, (owner,))
        if not job:
            return None
        await conn.execute("UPDATE pc_jobs SET payload = NULL WHERE id = %s", (job["id"],))
    return {"id": job["id"], "job": json.loads(state.cipher.decrypt(bytes(job["payload"])))}


@router.post("/result/{generation_id}", status_code=204)
async def result(generation_id: UUID, data: Result, request: Request):
    state = request.app.state
    async with state.db.connection() as conn:
        row = await one(conn, """
            UPDATE pc_jobs SET response = %s WHERE id = %s AND payload IS NULL AND response IS NULL
                AND expires_at > now() AND user_id = (SELECT user_id FROM pc_links WHERE token_hash = %s)
            RETURNING id
        """, (state.cipher.encrypt(data.model_dump_json().encode()), generation_id, bearer(request)))
        if not row:
            raise HTTPException(404, "The job is no longer active.")


@router.get("/jobs/{generation_id}")
async def read(generation_id: UUID, request: Request, user=Depends(current_user)):
    state = request.app.state
    async with state.db.connection() as conn:
        row = await one(conn, """
            SELECT response FROM pc_jobs WHERE id = %s AND user_id = %s AND expires_at > now()
        """, (generation_id, user["id"]))
        if not row:
            raise HTTPException(404, "The job expired or the PC was disconnected.")
        if row["response"] is None:
            return None
        return Result.model_validate_json(state.cipher.decrypt(bytes(row["response"])))

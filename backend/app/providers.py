import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.types.json import Jsonb
from uuid import UUID, uuid4

from .adapters import Ollama, ProviderError, make_adapter
from .auth import current_user
from .db import many, one
from .models import ProviderInput

router = APIRouter(prefix="/api/providers")
OLLAMA_NOT_CONFIGURED = "This Relay server has no Ollama connection. Use Browser AI here or open Relay locally to use Ollama."
PUBLIC = """
    id, kind, name, enabled, priority, requests_per_minute, models, availability,
    last_checked_at, unavailable_until, (secret IS NOT NULL) AS has_key
"""


@router.get("")
async def list_providers(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, f"SELECT {PUBLIC} FROM providers WHERE user_id = %s ORDER BY priority, created_at",
                          (user["id"],))


@router.post("/ollama/models")
async def discover_ollama_models(request: Request, user=Depends(current_user)):
    state = request.app.state
    url = state.settings.ollama_base_url
    if not url:
        raise HTTPException(409, OLLAMA_NOT_CONFIGURED)
    if not await state.limits.take(f"provider-check:{user['id']}", 15):
        raise HTTPException(429, "Try checking connections again in a minute.")
    try:
        models = await Ollama(state.http, None, url).check()
    except (ProviderError, httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise HTTPException(502, "Ollama is unavailable to this Relay server. Start Ollama and try again.") from exc
    return {"models": models}


def encrypted_key(request, data, existing=None):
    if data.kind == "ollama":
        if not request.app.state.settings.ollama_base_url:
            raise HTTPException(409, OLLAMA_NOT_CONFIGURED)
        return None
    if data.api_key:
        return request.app.state.cipher.encrypt(data.api_key.encode()).decode()
    if existing and existing["kind"] == data.kind and existing["secret"]:
        return existing["secret"]
    raise HTTPException(422, "Enter the API key for this connection.")


@router.post("", status_code=201)
async def create_provider(data: ProviderInput, request: Request, user=Depends(current_user)):
    secret = encrypted_key(request, data)
    async with request.app.state.db.connection() as conn:
        return await one(conn, f"""
            INSERT INTO providers (id, user_id, kind, name, secret, enabled, priority, requests_per_minute, models)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING {PUBLIC}
        """, (uuid4(), user["id"], data.kind, data.name, secret, data.enabled,
              data.priority, data.requests_per_minute, Jsonb([model.model_dump() for model in data.models])))


@router.put("/{provider_id}")
async def update_provider(provider_id: UUID, data: ProviderInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        current = await one(conn, "SELECT * FROM providers WHERE user_id = %s AND id = %s FOR UPDATE",
                            (user["id"], provider_id))
        if not current:
            raise HTTPException(404, "Provider connection not found.")
        secret = encrypted_key(request, data, current)
        changed = current["kind"] != data.kind or secret != current["secret"]
        return await one(conn, f"""
            UPDATE providers SET kind = %s, name = %s, secret = %s, enabled = %s, priority = %s,
                requests_per_minute = %s, models = %s, availability = CASE WHEN %s THEN 'unchecked' ELSE availability END,
                failures = CASE WHEN %s THEN 0 ELSE failures END,
                unavailable_until = CASE WHEN %s THEN NULL ELSE unavailable_until END,
                last_checked_at = CASE WHEN %s THEN NULL ELSE last_checked_at END
            WHERE user_id = %s AND id = %s RETURNING {PUBLIC}
        """, (data.kind, data.name, secret, data.enabled, data.priority, data.requests_per_minute,
              Jsonb([model.model_dump() for model in data.models]), changed, changed, changed, changed,
              user["id"], provider_id))


@router.delete("/{provider_id}", status_code=204)
async def delete_provider(provider_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        deleted = await conn.execute("DELETE FROM providers WHERE user_id = %s AND id = %s",
                                     (user["id"], provider_id))
        if not deleted.rowcount:
            raise HTTPException(404, "Provider connection not found.")


async def record_success(state, provider):
    async with state.db.connection() as conn:
        return await one(conn, f"""
            UPDATE providers SET availability = 'available', failures = 0, unavailable_until = NULL,
                last_checked_at = now() WHERE id = %s AND kind = %s AND secret IS NOT DISTINCT FROM %s
            RETURNING {PUBLIC}
        """, (provider["id"], provider["kind"], provider["secret"]))


async def record_failure(state, provider, error):
    provider_level = bool(error.retryable or error.disables or error.cooldown > 0)
    next_status = "rate_limited" if error.cooldown else "unavailable"
    async with state.db.connection() as conn:
        return await one(conn, f"""
            UPDATE providers SET
                availability = CASE WHEN %s THEN %s ELSE availability END,
                failures = CASE WHEN %s THEN failures + 1 ELSE failures END,
                unavailable_until = CASE
                    WHEN %s > 0 THEN now() + %s * interval '1 second'
                    WHEN %s THEN now() + interval '5 minutes'
                    WHEN %s AND failures >= 1 THEN now() + least(300, 10 * power(2, least(failures, 5))) * interval '1 second'
                    ELSE unavailable_until END,
                last_checked_at = now()
            WHERE id = %s AND kind = %s AND secret IS NOT DISTINCT FROM %s RETURNING {PUBLIC}
        """, (provider_level, next_status, error.retryable,
              error.cooldown, error.cooldown, error.disables, error.retryable,
              provider["id"], provider["kind"], provider["secret"]))


def adapter_error(exc):
    if isinstance(exc, ProviderError):
        return exc
    if isinstance(exc, InvalidToken):
        return ProviderError("The saved key cannot be decrypted. Replace it in AI Providers.", disables=True)
    return ProviderError("The provider could not be reached or returned an invalid response.", retryable=True)


async def cloud_models_paused(state, user_id):
    async with state.db.connection() as conn:
        user = await one(conn, "SELECT local_models_only FROM users WHERE id = %s", (user_id,))
    return not user or user["local_models_only"]


@router.post("/{provider_id}/check")
async def check_provider(provider_id: UUID, request: Request, user=Depends(current_user)):
    state = request.app.state
    async with state.db.connection() as conn:
        provider = await one(conn, "SELECT * FROM providers WHERE user_id = %s AND id = %s",
                             (user["id"], provider_id))
    if not provider:
        raise HTTPException(404, "Provider connection not found.")
    if provider["kind"] == "ollama" and not state.settings.ollama_base_url:
        raise HTTPException(409, OLLAMA_NOT_CONFIGURED)
    if provider["kind"] != "ollama" and await cloud_models_paused(state, user["id"]):
        raise HTTPException(409, "Cloud connections are paused in Local models only mode.")
    if not await state.limits.take(f"provider-check:{user['id']}", 15):
        raise HTTPException(429, "Try checking connections again in a minute.")
    try:
        models = await make_adapter(state.http, state.settings, state.cipher, provider).check()
    except (ProviderError, httpx.HTTPError, InvalidToken, ValueError, KeyError, TypeError, AttributeError) as exc:
        error = adapter_error(exc)
        return {"ok": False, "message": str(error), "models": [],
                "provider": await record_failure(state, provider, error)}
    saved = await record_success(state, provider)
    return {"ok": True, "message": "Connection verified.", "models": models, "provider": saved}

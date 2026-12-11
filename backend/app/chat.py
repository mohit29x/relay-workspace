import asyncio
import json
import logging
import time
from contextlib import aclosing
from datetime import datetime, timezone
from uuid import UUID, uuid4

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.types.json import Jsonb
from starlette.responses import StreamingResponse

from .adapters import ProviderError, make_adapter
from .auth import current_user
from .db import many, one
from .memory import RECENT_TURNS, build_transfer, latest_capacity, learn, summarize, tokens
from .models import GenerateInput
from .providers import adapter_error, record_failure, record_success
from .workspace import require_thread

router = APIRouter(prefix="/api/conversations")
logger = logging.getLogger(__name__)


def options(providers, data, preferred, content, attachments):
    if not data.automatic:
        provider = next((p for p in providers if p["id"] == data.provider_id), None)
        model = next((m for m in provider["models"] if m["id"] == data.model), None) if provider else None
        if not model:
            raise HTTPException(422, "The selected provider and model are no longer enabled.")
        return [(provider, model)]
    required = tokens(content)

    def ranking(model):
        return latest_capacity(model, attachments) < required, model["id"] != preferred

    candidates = []
    for provider in providers:
        model = min(provider["models"], key=ranking)
        candidates.append((provider, model))
    return sorted(candidates, key=lambda item: (*ranking(item[1]), item[0]["priority"]))


async def prepare(conn, user, thread_id, data):
    thread = await require_thread(conn, user["id"], thread_id, lock=True)
    if thread["generation_active"]:
        raise HTTPException(409, "A response is already generating for this conversation.")
    providers = await many(conn, """
        SELECT * FROM providers WHERE user_id = %s AND enabled ORDER BY priority, created_at
    """, (user["id"],))
    if not providers:
        raise HTTPException(422, "Connect and enable an AI provider before sending a message.")
    project = await one(conn, "SELECT preferred_model FROM projects WHERE id = %s", (thread["project_id"],))
    doc_ids = list(dict.fromkeys(data.document_ids))
    if doc_ids:
        documents = await many(conn, """
            SELECT id FROM documents WHERE user_id = %s AND id = ANY(%s::uuid[])
              AND project_id IS NOT DISTINCT FROM %s::uuid AND (conversation_id IS NULL OR conversation_id = %s)
        """, (user["id"], doc_ids, thread["project_id"], thread_id))
        if len(documents) != len(doc_ids):
            raise HTTPException(404, "An attachment is unavailable in this conversation.")
    if data.action == "send":
        content = data.content or "Please review the attached documents."
        message = await one(conn, """
            INSERT INTO messages (id, conversation_id, role, content)
            VALUES (%s, %s, 'user', %s) RETURNING id, sequence, role, content
        """, (uuid4(), thread_id, content))
        for document_id in doc_ids:
            await conn.execute("INSERT INTO message_documents VALUES (%s, %s)", (message["id"], document_id))
    else:
        target = await one(conn, """
            SELECT id, sequence, role, content FROM messages WHERE conversation_id = %s AND id = %s
        """, (thread_id, data.message_id))
        if not target:
            raise HTTPException(404, "Message not found.")
        if data.action == "edit":
            if target["role"] != "user":
                raise HTTPException(422, "Only your own messages can be edited.")
            await conn.execute("DELETE FROM messages WHERE conversation_id = %s AND sequence > %s",
                               (thread_id, target["sequence"]))
            await conn.execute("DELETE FROM memories WHERE source_message_id = %s", (target["id"],))
            await conn.execute("UPDATE messages SET content = %s WHERE id = %s", (data.content, target["id"]))
            message = {**target, "content": data.content}
            if target["sequence"] <= thread["summarized_through"]:
                await conn.execute("UPDATE conversations SET summary = '', summarized_through = 0 WHERE id = %s",
                                   (thread_id,))
        else:
            message = await one(conn, """
                SELECT id, sequence, role, content FROM messages
                WHERE conversation_id = %s AND role = 'user' ORDER BY sequence DESC LIMIT 1
            """, (thread_id,))
            if not message or (target["role"] == "user" and target["id"] != message["id"]) or (
                target["role"] == "assistant" and target["sequence"] <= message["sequence"]
            ):
                raise HTTPException(422, "Only the latest turn can be regenerated.")
            await conn.execute("DELETE FROM messages WHERE conversation_id = %s AND sequence > %s",
                               (thread_id, message["sequence"]))
        attachments = await many(conn, "SELECT document_id FROM message_documents WHERE message_id = %s",
                                 (message["id"],))
        doc_ids = [row["document_id"] for row in attachments]
    candidates = options(providers, data, project["preferred_model"] if project else "",
                         message["content"], doc_ids)
    await summarize(conn, thread_id)
    generation = uuid4()
    title = " ".join(message["content"].split())
    if len(title) > 55:
        title = title[:54] + "…"
    thread = await one(conn, """
        UPDATE conversations SET generation_id = %s, generation_started = now(), stop_requested = false,
            title = CASE WHEN title = 'New conversation' THEN %s ELSE title END, updated_at = now()
        WHERE id = %s RETURNING *
    """, (generation, title or "Document conversation", thread_id))
    recent = await many(conn, """
        SELECT role, content FROM messages WHERE conversation_id = %s ORDER BY sequence DESC LIMIT %s
    """, (thread_id, RECENT_TURNS))
    recent.reverse()
    return thread, message, recent, doc_ids, candidates


class Generation:
    def __init__(self, state, user, thread, message, recent, doc_ids, candidates, allow_fallback):
        self.state = state
        self.user = user
        self.thread = thread
        self.message = message
        self.recent = recent
        self.doc_ids = doc_ids
        self.candidates = candidates
        self.allow_fallback = allow_fallback
        self.events = asyncio.Queue()
        self.output = []
        self.output_size = 0
        self.provider = None
        self.model = None
        self.context = None
        self.attempt = None

    def emit(self, event, **data):
        self.events.put_nowait((event, data))

    async def stop_signal(self):
        while True:
            async with self.state.db.connection() as conn:
                row = await one(conn, "SELECT stop_requested FROM conversations WHERE id = %s AND generation_id = %s",
                                (self.thread["id"], self.thread["generation_id"]))
            if not row or row["stop_requested"]:
                return
            await asyncio.sleep(0.45)

    async def track(self, status):
        if self.attempt is None:
            return
        started, fallback, reported_input, reported_output = self.attempt
        succeeded = status != "error" or bool(self.output)
        input_tokens = reported_input if reported_input is not None else self.context.token_count if succeeded else 0
        output_tokens = reported_output if reported_output is not None else tokens("".join(self.output))
        is_estimated = succeeded and (reported_input is None or reported_output is None)
        price_in, price_out = self.model["input_price"], self.model["output_price"]
        cost = None
        if self.provider["kind"] == "ollama":
            cost = 0.0
        elif succeeded and price_in is not None and price_out is not None:
            cost = (input_tokens * price_in + output_tokens * price_out) / 1_000_000
        async with self.state.db.connection() as conn:
            await conn.execute("""
                INSERT INTO usage_events (id, user_id, conversation_id, provider_id, provider, model, status,
                    latency_ms, input_tokens, output_tokens, tokens_estimated, estimated_cost, fallback)
                SELECT %s, %s, c.id, (SELECT id FROM providers WHERE id = %s), %s, %s, %s, %s, %s, %s, %s, %s, %s
                FROM conversations c WHERE c.id = %s AND c.generation_id = %s
            """, (uuid4(), self.user["id"], self.provider["id"], self.provider["name"], self.model["id"],
                  status, round((time.monotonic() - started) * 1000), input_tokens, output_tokens, is_estimated,
                  cost, fallback, self.thread["id"], self.thread["generation_id"]))
        self.attempt = None

    async def run_providers(self):
        transfer = await build_transfer(self.state, self.user, self.thread, self.recent, self.doc_ids)
        if transfer.warning:
            self.emit("notice", message=transfer.warning)
        last_error = "No eligible providers are available."
        attempted = False
        for index, (provider, model) in enumerate(self.candidates):
            if attempted and not self.allow_fallback:
                break
            until = provider["unavailable_until"]
            if until and until > datetime.now(timezone.utc):
                last_error = f"{provider['name']} is cooling down after recent failures."
                continue
            self.context = transfer.package(model)
            self.provider, self.model = provider, model
            fallback = index > 0 and self.allow_fallback
            for attempt_number in range(3):
                rate = provider["requests_per_minute"]
                if rate and not await self.state.limits.take(f"provider-rpm:{provider['id']}", rate):
                    last_error = f"{provider['name']} reached its configured request limit."
                    break
                if attempt_number == 0:
                    self.emit("route", provider=provider["name"], model=model["id"], fallback=fallback)
                    if self.context.shortened:
                        self.emit("notice", message="The latest message was shortened to fit the model’s context window.")
                attempted = True
                self.attempt = [time.monotonic(), fallback and attempt_number == 0, None, None]
                try:
                    adapter = make_adapter(self.state.http, self.state.settings, self.state.cipher, provider)
                    done = False
                    async with aclosing(adapter.stream(model["id"], self.context, model["max_output"])) as stream:
                        async for chunk in stream:
                            if chunk.input_tokens is not None:
                                self.attempt[2] = chunk.input_tokens
                            if chunk.output_tokens is not None:
                                self.attempt[3] = chunk.output_tokens
                            if chunk.text:
                                self.output_size += len(chunk.text)
                                if self.output_size > 350_000:
                                    raise ProviderError("The provider response exceeded the workspace limit.")
                                self.output.append(chunk.text)
                                self.emit("delta", text=chunk.text)
                            if chunk.done:
                                done = True
                                break
                    if not done:
                        raise ProviderError("The provider stream closed unexpectedly.", retryable=True)
                    if not self.output:
                        raise ProviderError("The provider returned no visible text.")
                except (ProviderError, httpx.HTTPError, InvalidToken, ValueError, KeyError, TypeError) as exc:
                    error = adapter_error(exc)
                    last_error = f"{provider['name']}: {error}"
                    await self.track("interrupted" if self.output else "error")
                    await record_failure(self.state, provider, error)
                    if self.output:
                        return "interrupted", last_error
                    if not error.retryable or attempt_number == 2:
                        break
                    self.emit("notice", message=f"Retrying {provider['name']}…")
                    await asyncio.sleep(0.6 * 2 ** attempt_number)
                else:
                    await self.track("complete")
                    await record_success(self.state, provider)
                    return "complete", None
        return "error", last_error

    async def finish(self, status):
        async with self.state.db.connection() as conn:
            row = await one(conn, """
                SELECT id FROM conversations WHERE id = %s AND generation_id = %s FOR UPDATE
            """, (self.thread["id"], self.thread["generation_id"]))
            if not row:
                return None
            message = None
            if self.output:
                message = await one(conn, """
                    INSERT INTO messages (id, conversation_id, role, content, provider, model, status, sources)
                    VALUES (%s, %s, 'assistant', %s, %s, %s, %s, %s)
                    RETURNING id, role, content, provider, model, status, sources, created_at
                """, (uuid4(), self.thread["id"], "".join(self.output), self.provider["name"], self.model["id"],
                      "interrupted" if status == "error" else status, Jsonb(self.context.sources)))
                message["attachments"] = []
            await summarize(conn, self.thread["id"])
            await conn.execute("""
                UPDATE conversations SET generation_id = NULL, generation_started = NULL, stop_requested = false,
                    updated_at = now() WHERE id = %s
            """, (self.thread["id"],))
            return message

    async def run(self):
        route = asyncio.create_task(self.run_providers())
        monitor = asyncio.create_task(self.stop_signal())
        status, error = "error", None
        try:
            done, _ = await asyncio.wait(
                {route, monitor}, timeout=self.state.settings.generation_timeout, return_when=asyncio.FIRST_COMPLETED
            )
            if route in done:
                status, error = route.result()
            elif monitor in done:
                monitor.result()
                status = "stopped"
            else:
                status, error = "interrupted", "The generation exceeded the time limit."
        except asyncio.CancelledError:
            status, error = "interrupted", "The workspace is shutting down."
        except Exception:
            logger.exception("Generation failed for conversation %s", self.thread["id"])
            status, error = "interrupted", "Generation failed. Try again."
        finally:
            for task in (route, monitor):
                if not task.done():
                    task.cancel()
            await asyncio.gather(route, monitor, return_exceptions=True)
            if status == "complete" and self.user["memory_enabled"] and self.user["learn_memories"]:
                try:
                    await asyncio.wait_for(learn(self.state, self.user, self.thread, self.message), timeout=60)
                except Exception:
                    logger.exception("Could not update conversation memory for %s", self.thread["id"])
                    self.emit("notice", message="The response completed, but Relay could not save a memory from it.")
            try:
                await self.track(status)
                saved = await self.finish(status)
            except Exception:
                logger.exception("Could not save generation for conversation %s", self.thread["id"])
                saved, status, error = None, "error", "Could not save the response. Reload the conversation."
            if error:
                self.emit("error", message=error)
            self.emit("done", status=status, message=saved)
            self.events.put_nowait(None)
    async def stream(self):
        yield "event: start\ndata: {}\n\n"
        while True:
            try:
                signal = await asyncio.wait_for(self.events.get(), timeout=12)
            except TimeoutError:
                yield ": heartbeat\n\n"
                continue
            if signal is None:
                return
            event, data = signal
            yield f"event: {event}\ndata: {json.dumps(data, default=str, ensure_ascii=False)}\n\n"


@router.post("/{thread_id}/generate")
async def generate(thread_id: UUID, data: GenerateInput, request: Request, user=Depends(current_user)):
    state = request.app.state
    if not await state.limits.take(f"generation:{user['id']}", 30):
        raise HTTPException(429, "Try sending again in a minute.")
    async with state.db.connection() as conn:
        thread, message, recent, doc_ids, candidates = await prepare(conn, user, thread_id, data)
    generation = Generation(state, user, thread, message, recent, doc_ids, candidates,
                            data.automatic and user["allow_fallback"])
    job = asyncio.create_task(generation.run())
    state.jobs.add(job)
    job.add_done_callback(state.jobs.discard)
    return StreamingResponse(generation.stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})


@router.post("/{thread_id}/stop")
async def stop(thread_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        await require_thread(conn, user["id"], thread_id)
        row = await one(conn, """
            UPDATE conversations SET stop_requested = true WHERE id = %s AND user_id = %s
              AND generation_started > now() - interval '12 minutes'
            RETURNING id
        """, (thread_id, user["id"]))
    return {"stopping": bool(row)}

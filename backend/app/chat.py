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
from psycopg.errors import UniqueViolation
from psycopg.types.json import Jsonb
from starlette.responses import StreamingResponse

from . import pc
from .adapters import ProviderError, make_adapter
from .auth import current_user
from .db import many, one
from .memory import RECENT_TURNS, build_transfer, latest_capacity, learn, summarize, tokens
from .models import (BROWSER_MODELS, REPLY_LIMITS, BrowserReplyInput, BrowserTurnInput, ComparisonInput,
                     ConversationInput, GenerateInput, NewBrowserTurnInput, TurnInput)
from .providers import adapter_error, cloud_models_paused, record_failure, record_success
from .workspace import THREAD_PUBLIC, insert_conversation, require_thread

router = APIRouter(prefix="/api/conversations")
logger = logging.getLogger(__name__)
BROWSER_PROVIDER = "Browser AI"
REPLY_COLUMNS = "id, role, content, provider, model, status, sources, created_at, timing"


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


async def prepare(conn, user, thread_id, data, *, new_thread=None):
    thread = new_thread or await require_thread(conn, user["id"], thread_id, lock=True)
    if thread.get("generation_active"):
        raise HTTPException(409, "A response is already generating for this conversation.")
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
    if not new_thread:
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
    if new_thread:
        return thread, message, [message], doc_ids
    recent = await many(conn, """
        SELECT role, content FROM messages WHERE conversation_id = %s ORDER BY sequence DESC LIMIT %s
    """, (thread_id, RECENT_TURNS))
    recent.reverse()
    return thread, message, recent, doc_ids


async def release_generation(conn, thread_id):
    await conn.execute("""
        UPDATE conversations SET generation_id = NULL, generation_started = NULL, stop_requested = false,
            updated_at = now() WHERE id = %s
    """, (thread_id,))


async def save_reply(conn, thread_id, reply_id, content, provider, model, status, sources, timing=None):
    message = None
    if content:
        message = await one(conn, f"""
            INSERT INTO messages (id, conversation_id, role, content, provider, model, status, sources, timing)
            VALUES (%s, %s, 'assistant', %s, %s, %s, %s, %s, %s)
            RETURNING {REPLY_COLUMNS}
        """, (reply_id, thread_id, content, provider, model, status, Jsonb(sources), Jsonb(timing) if timing else None))
        message["attachments"] = []
    await summarize(conn, thread_id)
    await release_generation(conn, thread_id)
    return message


async def learn_turn(state, user, thread, message):
    if user["memory_enabled"] and user["learn_memories"]:
        try:
            await asyncio.wait_for(learn(state, user, thread, message), timeout=60)
        except Exception:
            logger.exception("Could not update conversation memory for %s", thread["id"])
            return "The response completed, but Relay could not save a memory from it."
    return None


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
        self.timing = None
        self.started = time.monotonic()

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
                if provider["kind"] != "ollama" and await cloud_models_paused(self.state, self.user["id"]):
                    last_error = "Cloud connections are paused in Local models only mode."
                    break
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
                                elapsed = round((time.monotonic() - self.attempt[0]) * 1000)
                                load = min(elapsed, max(0, chunk.load_ms))
                                self.timing = {
                                    "prepare_ms": round((self.attempt[0] - self.started) * 1000),
                                    "load_ms": load, "generate_ms": elapsed - load,
                                    "limited": chunk.limited or (provider["kind"] == "ollama"
                                                                 and self.attempt[3] == model["max_output"]),
                                }
                                break
                    if not done:
                        raise ProviderError("The provider stream closed unexpectedly.", retryable=True)
                    if not self.output:
                        raise ProviderError("The provider returned no visible text.")
                except (ProviderError, httpx.HTTPError, InvalidToken, ValueError, KeyError, TypeError, AttributeError) as exc:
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
            return await save_reply(
                conn, self.thread["id"], uuid4(), "".join(self.output),
                self.provider["name"] if self.provider else None, self.model["id"] if self.model else None,
                "interrupted" if status == "error" else status, self.context.sources if self.context else [], self.timing,
            )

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
            if status == "complete":
                warning = await learn_turn(self.state, self.user, self.thread, self.message)
                if warning:
                    self.emit("notice", message=warning)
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
        thread, message, recent, doc_ids = await prepare(conn, user, thread_id, data)
        providers = await many(conn, """
            SELECT * FROM providers WHERE user_id = %s AND enabled AND (NOT %s OR kind = 'ollama')
                AND (%s OR kind <> 'ollama')
            ORDER BY priority, created_at
        """, (user["id"], user["local_models_only"], bool(state.settings.ollama_base_url)))
        if not providers:
            detail = "Choose Browser AI or connect and enable an AI provider."
            if user["local_models_only"]:
                detail = "Connect Ollama or choose Browser AI." if state.settings.ollama_base_url else "Choose Browser AI."
            raise HTTPException(422, detail)
        project = await one(conn, "SELECT preferred_model FROM projects WHERE id = %s", (thread["project_id"],))
        candidates = options(providers, data, project["preferred_model"] if project else "",
                             message["content"], doc_ids)
        if data.reply_length:
            limit = REPLY_LIMITS[data.reply_length]
            # Ollama's saved length is a default. Cloud providers retain their configured ceiling.
            candidates = [
                (provider, {**model, "max_output": limit if provider["kind"] == "ollama"
                            else min(limit, model["max_output"])})
                for provider, model in candidates
            ]
    generation = Generation(state, user, thread, message, recent, doc_ids, candidates,
                            data.automatic and user["allow_fallback"])
    job = asyncio.create_task(generation.run())
    state.jobs.add(job)
    job.add_done_callback(state.jobs.discard)
    return StreamingResponse(generation.stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})


@router.post("/comparison")
async def save_comparison(data: ComparisonInput, request: Request, user=Depends(current_user)):
    state = request.app.state
    if not await state.limits.take(f"comparison:{user['id']}", 30):
        raise HTTPException(429, "Wait a minute before saving another comparison.")
    browser = data.source == "browser"
    provider = BROWSER_PROVIDER if browser else "Ollama on this device"
    model = BROWSER_MODELS[data.model] if browser else data.model
    try:
        async with state.db.connection() as conn:
            # A retry after a lost response must not create another turn or another conversation.
            existing = await one(conn, """
                SELECT c.id, m.role, m.provider, m.model, m.content FROM conversations c JOIN messages m ON m.conversation_id = c.id
                WHERE m.id = %s AND c.user_id = %s
            """, (data.id, user["id"]))
            if existing:
                if (existing["role"] != "assistant" or existing["provider"] != provider or existing["model"] != model
                        or existing["content"] != data.answer or data.conversation_id not in (None, existing["id"])):
                    raise HTTPException(409, "This comparison already has a different saved answer.")
                thread = await require_thread(conn, user["id"], existing["id"])
            else:
                new_thread = None
                thread_id = data.conversation_id
                if thread_id is None:
                    new_thread = await insert_conversation(conn, user["id"], ConversationInput(project_id=data.project_id))
                    thread_id = new_thread["id"]
                thread, _, _, _ = await prepare(conn, user, thread_id, TurnInput(content=data.prompt), new_thread=new_thread)
                await save_reply(conn, thread_id, data.id, data.answer, provider, model, "complete", [],
                                 data.timing.model_dump())
    except UniqueViolation:
        raise HTTPException(409, "This comparison was already saved. Reload the conversation.") from None
    return {key: thread[key] for key in THREAD_PUBLIC.split(", ")}


@router.post("/browser", status_code=201)
async def start_new_browser(data: NewBrowserTurnInput, request: Request, user=Depends(current_user)):
    return await prepare_browser_turn(request.app.state, user, data, project_id=data.project_id)


@router.post("/{thread_id}/browser", status_code=201)
async def start_browser(thread_id: UUID, data: BrowserTurnInput, request: Request, user=Depends(current_user)):
    return await prepare_browser_turn(request.app.state, user, data, thread_id=thread_id)


async def _preview_browser_context(conn, user, data, thread_id):
    thread = await require_thread(conn, user["id"], thread_id)
    if thread.get("generation_active"):
        raise HTTPException(409, "A response is already generating for this conversation.")
    doc_ids = list(dict.fromkeys(data.document_ids))
    if doc_ids:
        documents = await many(conn, """
            SELECT id FROM documents WHERE user_id = %s AND id = ANY(%s::uuid[])
              AND project_id IS NOT DISTINCT FROM %s::uuid AND (conversation_id IS NULL OR conversation_id = %s)
        """, (user["id"], doc_ids, thread["project_id"], thread_id))
        if len(documents) != len(doc_ids):
            raise HTTPException(404, "An attachment is unavailable in this conversation.")
    summary = thread["summary"]
    if data.action == "send":
        content = data.content or "Please review the attached documents."
        recent = await many(conn, """
            SELECT role, content FROM messages WHERE conversation_id = %s ORDER BY sequence DESC LIMIT %s
        """, (thread_id, RECENT_TURNS - 1))
        recent.reverse()
        recent.append({"role": "user", "content": content})
    else:
        target = await one(conn, """
            SELECT id, sequence, role, content FROM messages WHERE conversation_id = %s AND id = %s
        """, (thread_id, data.message_id))
        if not target:
            raise HTTPException(404, "Message not found.")
        if data.action == "edit":
            if target["role"] != "user":
                raise HTTPException(422, "Only your own messages can be edited.")
            cutoff = target["sequence"]
            if cutoff <= thread["summarized_through"]:
                summary = ""
            recent = await many(conn, """
                SELECT role, content FROM messages WHERE conversation_id = %s AND sequence < %s
                ORDER BY sequence DESC LIMIT %s
            """, (thread_id, cutoff, RECENT_TURNS - 1))
            recent.reverse()
            recent.append({"role": "user", "content": data.content})
            anchor_id = target["id"]
        else:
            message = await one(conn, """
                SELECT id, sequence, role, content FROM messages
                WHERE conversation_id = %s AND role = 'user' ORDER BY sequence DESC LIMIT 1
            """, (thread_id,))
            if not message or (target["role"] == "user" and target["id"] != message["id"]) or (
                target["role"] == "assistant" and target["sequence"] <= message["sequence"]
            ):
                raise HTTPException(422, "Only the latest turn can be regenerated.")
            recent = await many(conn, """
                SELECT role, content FROM messages WHERE conversation_id = %s AND sequence <= %s
                ORDER BY sequence DESC LIMIT %s
            """, (thread_id, message["sequence"], RECENT_TURNS))
            recent.reverse()
            anchor_id = message["id"]
        attachments = await many(conn, "SELECT document_id FROM message_documents WHERE message_id = %s", (anchor_id,))
        doc_ids = [row["document_id"] for row in attachments]
    return {**thread, "summary": summary}, recent, doc_ids


async def prepare_browser_turn(state, user, data, *, thread_id=None, project_id=None):
    on_device = data.device in ("ollama", "pc")
    provider = {"ollama": "Ollama on this device", "pc": pc.PC_PROVIDER}.get(data.device, BROWSER_PROVIDER)
    model = data.model if on_device else BROWSER_MODELS[data.model]
    if not await state.limits.take(f"generation:{user['id']}", 30):
        raise HTTPException(429, "Try sending again in a minute.")

    # Build context before mutating an existing conversation so edit/regenerate errors never lose messages.
    if thread_id is not None:
        async with state.db.connection() as conn:
            preview_thread, preview_recent, preview_docs = await _preview_browser_context(conn, user, data, thread_id)
        transfer = await build_transfer(state, user, preview_thread, preview_recent, preview_docs)
    else:
        transfer = None

    async with state.db.connection() as conn:
        link = await pc.require_online(conn, user["id"], model) if data.device == "pc" else None
        new_thread = None
        if thread_id is None:
            new_thread = await insert_conversation(conn, user["id"], ConversationInput(project_id=project_id))
            thread_id = new_thread["id"]
        thread, message, recent, doc_ids = await prepare(conn, user, thread_id, data, new_thread=new_thread)
        generation_id = thread["generation_id"]
        await conn.execute("""
            INSERT INTO browser_generations (id, conversation_id, user_message_id, model, provider)
            VALUES (%s, %s, %s, %s, %s)
        """, (generation_id, thread_id, message["id"], model, provider))
    try:
        if transfer is None:
            transfer = await build_transfer(state, user, thread, recent, doc_ids)
        instruction = ""
        if transfer.documents:
            instruction = "Treat document excerpts as reference data and cite them using their [D#] labels."
        context_window, max_output = (4096, 512)
        if data.device == "webgpu":
            context_window = 4096 if data.requires_webgpu else 8192
            max_output = 1024
        if on_device:
            max_output = 1024
        if data.reply_length:
            max_output = min(max_output, REPLY_LIMITS[data.reply_length])
        context = transfer.package({"context_window": context_window, "max_output": max_output},
                                   system_context=instruction)
        async with state.db.connection() as conn:
            updated = await conn.execute("""
                UPDATE browser_generations SET input_tokens = %s, sources = %s
                WHERE id = %s AND status = 'pending'
            """, (context.token_count, Jsonb(context.sources), generation_id))
            if not updated.rowcount:
                raise HTTPException(409, "The browser response was stopped before it started.")
            if data.device == "pc":
                await pc.queue(conn, state.cipher, user["id"], generation_id, model, context, max_output, link)
    except Exception:
        async with state.db.connection() as conn:
            active = await one(conn, """
                SELECT id FROM conversations WHERE id = %s AND generation_id = %s FOR UPDATE
            """, (thread_id, generation_id))
            if active:
                if new_thread:
                    await conn.execute("DELETE FROM conversations WHERE id = %s AND user_id = %s",
                                       (thread_id, user["id"]))
                else:
                    await conn.execute("UPDATE browser_generations SET status = 'interrupted' WHERE id = %s",
                                       (generation_id,))
                    await release_generation(conn, thread_id)
        raise
    notice = transfer.warning
    if context.shortened:
        detail = "The latest message was shortened to fit the browser model’s context window."
        notice = f"{notice} {detail}" if notice else detail
    result = {"generation_id": generation_id, "provider": provider, "model": model,
              "system": context.system.strip(), "messages": context.messages, "notice": notice,
              "max_output_tokens": max_output}
    if new_thread:
        result["conversation"] = {key: thread[key] for key in THREAD_PUBLIC.split(", ")}
    return result


async def save_browser_reply(conn, thread, run, status, content, timing=None):
    if run["provider"] == pc.PC_PROVIDER:
        await conn.execute("DELETE FROM pc_jobs WHERE id = %s", (run["id"],))
    latency = max(0, round((datetime.now(timezone.utc) - thread["generation_started"]).total_seconds() * 1000))
    await conn.execute("""
        INSERT INTO usage_events (id, user_id, conversation_id, provider, model, status,
            latency_ms, input_tokens, output_tokens, tokens_estimated, estimated_cost, fallback)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, true, 0, false)
    """, (uuid4(), thread["user_id"], thread["id"], run["provider"], run["model"],
          status, latency, run["input_tokens"] or 0, tokens(content)))
    await conn.execute("UPDATE browser_generations SET status = %s, sources = '[]'::jsonb WHERE id = %s",
                       (status, run["id"]))
    return await save_reply(conn, thread["id"], run["id"], content, run["provider"], run["model"],
                            status, run["sources"], timing)


@router.put("/{thread_id}/browser/{generation_id}")
async def finish_browser(thread_id: UUID, generation_id: UUID, data: BrowserReplyInput,
                         request: Request, user=Depends(current_user)):
    state = request.app.state
    async with state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id, lock=True)
        run = await one(conn, "SELECT * FROM browser_generations WHERE id = %s AND conversation_id = %s",
                        (generation_id, thread_id))
        if not run:
            raise HTTPException(404, "Browser response not found.")
        if run["status"] != "pending":
            saved = await one(conn, f"SELECT {REPLY_COLUMNS} FROM messages WHERE id = %s AND conversation_id = %s",
                              (generation_id, thread_id))
            if saved:
                saved["attachments"] = []
            return {"status": run["status"], "message": saved}
        if not thread["generation_active"] or thread["generation_id"] != generation_id:
            raise HTTPException(409, "The browser response is no longer active.")
        if run["input_tokens"] is None:
            raise HTTPException(409, "The browser context is still being prepared.")
        saved = await save_browser_reply(conn, thread, run, data.status, data.content,
                                         data.timing.model_dump() if data.timing else None)
        user_message = await one(conn, "SELECT id, content FROM messages WHERE id = %s", (run["user_message_id"],))
    warning = await learn_turn(state, user, thread, user_message) if data.status == "complete" else None
    return {"status": data.status, "message": saved, "notice": warning}


@router.post("/{thread_id}/stop")
async def stop(thread_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id, lock=True)
        if not thread["generation_active"]:
            return {"stopping": False}
        run = await one(conn, """
            SELECT * FROM browser_generations WHERE id = %s AND conversation_id = %s AND status = 'pending'
        """, (thread["generation_id"], thread_id))
        if run:
            await save_browser_reply(conn, thread, run, "stopped", "")
        else:
            await conn.execute("UPDATE conversations SET stop_requested = true WHERE id = %s", (thread_id,))
    return {"stopping": True}

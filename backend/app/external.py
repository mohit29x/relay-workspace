import json
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.errors import UniqueViolation
from pydantic import AnyHttpUrl, ConfigDict, Field, field_validator, model_validator

from .auth import current_user
from .db import many, one
from .memory import EmbeddingError, summarize
from .models import Input, MemoryContent, Name
from .workspace import THREAD_PUBLIC, require_project, require_thread

router = APIRouter(prefix="/api")
MAX_MESSAGES = 100
MAX_MEMORIES = 20
EXPORT_BUDGET = 192_000


class WebsiteInput(Input):
    name: Name
    url: AnyHttpUrl

    @field_validator("url")
    @classmethod
    def public_address(cls, url):
        if url.username is not None or url.password is not None or len(str(url)) > 2048:
            raise ValueError("Enter a website address of up to 2,048 characters without embedded credentials.")
        return url


class TransferMessage(Input):
    model_config = ConfigDict(str_strip_whitespace=False, extra="forbid")
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=80_000)
    status: Literal["complete", "stopped", "interrupted"] = "complete"

    @field_validator("content")
    @classmethod
    def visible_text(cls, text):
        if not text.strip():
            raise ValueError("Add text to each message.")
        return text


class ContextArchive(Input):
    format: Literal["relay-context"]
    version: Literal[1]
    title: Name
    notes: str = Field(default="", max_length=12_000)
    messages: list[TransferMessage] = Field(default_factory=list, max_length=MAX_MESSAGES)
    memories: list[MemoryContent] = Field(default_factory=list, max_length=MAX_MEMORIES)
    truncated: bool = False


class ContextImport(Input):
    archive: ContextArchive
    conversation_id: UUID | None = None
    project_id: UUID | None = None
    source: Name | None = None
    restore_memories: bool = False

    @model_validator(mode="after")
    def valid_destination(self):
        if self.conversation_id and self.project_id:
            raise ValueError("An existing conversation already has a project scope.")
        if not (self.archive.messages or self.archive.notes or self.restore_memories and self.archive.memories):
            raise ValueError("Import at least one message, a context note, or a saved memory.")
        return self


@router.get("/ai-websites")
async def websites(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, """
            SELECT id, name, url FROM ai_websites WHERE user_id = %s ORDER BY lower(name), id
        """, (user["id"],))


@router.post("/ai-websites", status_code=201)
async def create_website(data: WebsiteInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        row = await one(conn, """
            INSERT INTO ai_websites (id, user_id, name, url) VALUES (%s, %s, %s, %s)
            ON CONFLICT (user_id, url) DO NOTHING RETURNING id, name, url
        """, (uuid4(), user["id"], data.name, str(data.url)))
    if not row:
        raise HTTPException(409, "This website is already saved.")
    return row


@router.put("/ai-websites/{website_id}")
async def update_website(website_id: UUID, data: WebsiteInput, request: Request, user=Depends(current_user)):
    try:
        async with request.app.state.db.connection() as conn:
            row = await one(conn, """
                UPDATE ai_websites SET name = %s, url = %s WHERE id = %s AND user_id = %s
                RETURNING id, name, url
            """, (data.name, str(data.url), website_id, user["id"]))
    except UniqueViolation as exc:
        raise HTTPException(409, "This website is already saved.") from exc
    if not row:
        raise HTTPException(404, "Website not found.")
    return row


@router.delete("/ai-websites/{website_id}", status_code=204)
async def delete_website(website_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        deleted = await conn.execute("DELETE FROM ai_websites WHERE id = %s AND user_id = %s",
                                     (website_id, user["id"]))
        if not deleted.rowcount:
            raise HTTPException(404, "Website not found.")


def json_size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


@router.get("/conversations/{thread_id}/context")
async def export_context(thread_id: UUID, request: Request, include_memories: bool = False,
                         include_project: bool = False, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id)
        recent = await many(conn, """
            SELECT role, left(content, 24000) AS content, status, length(content) > 24000 AS clipped
            FROM messages WHERE conversation_id = %s ORDER BY sequence DESC LIMIT %s
        """, (thread_id, MAX_MESSAGES + 1))
        project = await one(conn, "SELECT name, instructions FROM projects WHERE id = %s AND user_id = %s",
                            (thread["project_id"], user["id"])) if include_project and thread["project_id"] else None
        memories = await many(conn, """
            SELECT title, content, category FROM memories
            WHERE user_id = %s AND (project_id IS NULL OR project_id = %s)
            ORDER BY (project_id IS NOT NULL) DESC, updated_at DESC, id LIMIT %s
        """, (user["id"], thread["project_id"], MAX_MEMORIES + 1)) if include_memories else []

    notes = thread["summary"]
    if project and project["instructions"]:
        notes = f"Project instructions for {project['name']}\n{project['instructions']}\n\n{notes}".strip()
    archive = {"format": "relay-context", "version": 1, "title": thread["title"], "notes": notes[:12_000],
               "messages": [], "memories": [],
               "truncated": len(recent) > MAX_MESSAGES or len(memories) > MAX_MEMORIES or len(notes) > 12_000}
    remaining = EXPORT_BUDGET - json_size(archive)
    for row in recent[:MAX_MESSAGES]:
        clipped = row.pop("clipped")
        if not row["content"].strip():
            archive["truncated"] = True
            continue
        remaining -= json_size(row) + 1
        if remaining < 0:
            archive["truncated"] = True
            break
        archive["messages"].append(row)
        archive["truncated"] |= clipped
    archive["messages"].reverse()
    for memory in memories[:MAX_MEMORIES]:
        remaining -= json_size(memory) + 1
        if remaining < 0:
            archive["truncated"] = True
            break
        archive["memories"].append(memory)
    if not (archive["messages"] or archive["notes"] or archive["memories"]):
        raise HTTPException(422, "This conversation has no context to export yet.")
    return archive


def merge_notes(incoming: str, existing: str, limit: int = 12_000) -> str:
    if not existing:
        return incoming[:limit]
    if not incoming:
        return existing[:limit]
    combined = f"{incoming}\n\n{existing}"
    if len(combined) <= limit:
        return combined
    # Preserve both the incoming notes and the most recent tail of the existing summary.
    sep = "\n\n"
    existing_keep = min(len(existing), max(limit // 2, limit - len(incoming) - len(sep)))
    incoming_keep = min(len(incoming), limit - existing_keep - len(sep))
    return f"{incoming[:incoming_keep].rstrip()}{sep}{existing[-existing_keep:].lstrip()}"


@router.post("/context/import", status_code=201)
async def import_context(data: ContextImport, request: Request, user=Depends(current_user)):
    state = request.app.state
    if not await state.limits.take(f"context-import:{user['id']}", 30):
        raise HTTPException(429, "Try importing again in a minute.")
    owner = user["id"]
    archive = data.archive
    memory_embeddings: list[str | None] = [None] * len(archive.memories)
    if data.restore_memories and archive.memories:
        try:
            memory_embeddings = await state.embedder.encode(
                [f"{item.title}\n{item.content}" for item in archive.memories]
            )
        except EmbeddingError:
            memory_embeddings = [None] * len(archive.memories)
    async with state.db.connection() as conn:
        if data.conversation_id:
            thread = await require_thread(conn, owner, data.conversation_id, lock=True)
            if thread["generation_active"]:
                raise HTTPException(409, "Stop the active response before importing into this conversation.")
            if archive.notes:
                notes = merge_notes(archive.notes, thread["summary"])
                await conn.execute("UPDATE conversations SET summary = %s WHERE id = %s",
                                   (notes, thread["id"]))
        else:
            await require_project(conn, owner, data.project_id)
            thread = await one(conn, """
                INSERT INTO conversations (id, user_id, project_id, title, summary)
                VALUES (%s, %s, %s, %s, %s) RETURNING id, project_id
            """, (uuid4(), owner, data.project_id, archive.title, archive.notes))
        if archive.messages:
            async with conn.cursor() as cursor:
                await cursor.executemany("""
                    INSERT INTO messages (id, conversation_id, role, content, provider, model, status)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                """, [(uuid4(), thread["id"], item.role, item.content,
                       "Imported" if item.role == "assistant" else None,
                       (data.source or "Imported reply") if item.role == "assistant" else None,
                       item.status) for item in archive.messages])
        if data.restore_memories:
            async with conn.cursor() as cursor:
                await cursor.executemany("""
                    INSERT INTO memories (id, user_id, project_id, title, content, category, embedding)
                    SELECT %s, %s, %s::uuid, %s, %s, %s, %s::vector
                    WHERE NOT EXISTS (
                        SELECT 1 FROM memories WHERE user_id = %s AND project_id IS NOT DISTINCT FROM %s::uuid
                            AND lower(content) = lower(%s) AND category = %s
                    )
                """, [(uuid4(), owner, thread["project_id"], item.title, item.content, item.category, embedding,
                       owner, thread["project_id"], item.content, item.category)
                      for item, embedding in zip(archive.memories, memory_embeddings, strict=True)])
        await summarize(conn, thread["id"])
        return await one(conn, f"""
            UPDATE conversations SET updated_at = now() WHERE id = %s RETURNING {THREAD_PUBLIC}
        """, (thread["id"],))

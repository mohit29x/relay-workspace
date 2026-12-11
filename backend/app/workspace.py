import asyncio
import os
import subprocess
import sys
import unicodedata
from pathlib import Path, PurePosixPath
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile

from .auth import current_user
from .db import many, one
from .extract import DocumentError, extract_text
from .memory import EmbeddingError
from .models import ConversationInput, MemoryInput, ProjectInput, Rename

router = APIRouter(prefix="/api")
PROJECT_PUBLIC = "id, name, description, instructions, preferred_model, created_at, updated_at"
THREAD_PUBLIC = "id, title, project_id, created_at, updated_at"
MEMORY_PUBLIC = "id, title, content, category, project_id, created_at, updated_at"
DOCUMENT_PUBLIC = "id, filename, project_id, conversation_id, size_bytes, chunk_count, created_at"
TEXT_TYPES = {
    ".txt", ".md", ".markdown", ".csv", ".py", ".js", ".ts", ".tsx", ".jsx", ".json", ".yaml",
    ".yml", ".html", ".css", ".sql", ".sh", ".ps1", ".go", ".rs", ".java", ".c", ".cpp", ".h",
    ".cs", ".rb", ".toml", ".xml", ".swift", ".kt", ".vue", ".svelte", ".ipynb",
}


async def require_project(conn, user_id, project_id):
    if project_id and not await one(conn, "SELECT id FROM projects WHERE user_id = %s AND id = %s",
                                    (user_id, project_id)):
        raise HTTPException(404, "Project not found.")


async def require_thread(conn, user_id, thread_id, *, lock=False):
    clause = " FOR UPDATE" if lock else ""
    thread = await one(conn, f"""
        SELECT *, (generation_started > now() - interval '12 minutes') AS generation_active
        FROM conversations WHERE user_id = %s AND id = %s{clause}
    """, (user_id, thread_id))
    if not thread:
        raise HTTPException(404, "Conversation not found.")
    return thread


@router.get("/projects")
async def projects(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, f"SELECT {PROJECT_PUBLIC} FROM projects WHERE user_id = %s ORDER BY updated_at DESC",
                          (user["id"],))


@router.post("/projects", status_code=201)
async def create_project(data: ProjectInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await one(conn, f"""
            INSERT INTO projects (id, user_id, name, description, instructions, preferred_model)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING {PROJECT_PUBLIC}
        """, (uuid4(), user["id"], data.name, data.description, data.instructions, data.preferred_model))


@router.put("/projects/{project_id}")
async def update_project(project_id: UUID, data: ProjectInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        row = await one(conn, f"""
            UPDATE projects SET name = %s, description = %s, instructions = %s, preferred_model = %s,
                updated_at = now() WHERE user_id = %s AND id = %s RETURNING {PROJECT_PUBLIC}
        """, (data.name, data.description, data.instructions, data.preferred_model, user["id"], project_id))
    if not row:
        raise HTTPException(404, "Project not found.")
    return row


@router.delete("/projects/{project_id}", status_code=204)
async def delete_project(project_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], project_id)
        running = await one(conn, """
            SELECT id FROM conversations WHERE user_id = %s AND project_id = %s
                AND generation_started > now() - interval '12 minutes' LIMIT 1
        """, (user["id"], project_id))
        if running:
            raise HTTPException(409, "Stop active generations before deleting the project.")
        await conn.execute("DELETE FROM projects WHERE user_id = %s AND id = %s", (user["id"], project_id))


@router.get("/conversations")
async def conversations(request: Request, project_id: UUID | None = None,
                        q: str = Query(default="", max_length=160), user=Depends(current_user)):
    search = q.strip().lower()
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], project_id)
        return await many(conn, f"""
            SELECT {THREAD_PUBLIC} FROM conversations c WHERE c.user_id = %s
                AND (%s::uuid IS NULL OR c.project_id = %s)
                AND (%s = '' OR strpos(lower(c.title), %s) > 0 OR EXISTS (
                    SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND strpos(lower(m.content), %s) > 0
                ))
            ORDER BY c.updated_at DESC LIMIT 150
        """, (user["id"], project_id, project_id, search, search, search))


@router.post("/conversations", status_code=201)
async def create_conversation(data: ConversationInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], data.project_id)
        return await one(conn, f"""
            INSERT INTO conversations (id, user_id, project_id, title) VALUES (%s, %s, %s, %s)
            RETURNING {THREAD_PUBLIC}
        """, (uuid4(), user["id"], data.project_id, data.title))


@router.get("/conversations/{thread_id}")
async def conversation(thread_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id)
        messages = await many(conn, """
            SELECT m.id, m.role, m.content, m.provider, m.model, m.status, m.created_at, m.sources,
                coalesce((
                    SELECT jsonb_agg(jsonb_build_object('id', d.id, 'filename', d.filename) ORDER BY d.created_at)
                    FROM message_documents md JOIN documents d ON md.document_id = d.id WHERE md.message_id = m.id
                ), '[]'::jsonb) AS attachments
            FROM messages m WHERE m.conversation_id = %s ORDER BY m.sequence
        """, (thread_id,))
    return {"conversation": {key: thread[key] for key in THREAD_PUBLIC.split(", ")},
            "summary": thread["summary"], "generation_active": bool(thread["generation_active"]), "messages": messages}


@router.patch("/conversations/{thread_id}")
async def rename_conversation(thread_id: UUID, data: Rename, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        row = await one(conn, f"""
            UPDATE conversations SET title = %s, updated_at = now() WHERE user_id = %s AND id = %s
            RETURNING {THREAD_PUBLIC}
        """, (data.title, user["id"], thread_id))
    if not row:
        raise HTTPException(404, "Conversation not found.")
    return row


@router.delete("/conversations/{thread_id}", status_code=204)
async def delete_conversation(thread_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id, lock=True)
        if thread["generation_active"]:
            raise HTTPException(409, "Stop the active response before deleting this conversation.")
        await conn.execute("DELETE FROM conversations WHERE id = %s", (thread_id,))


@router.get("/memories")
async def memories(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, f"SELECT {MEMORY_PUBLIC} FROM memories WHERE user_id = %s ORDER BY updated_at DESC",
                          (user["id"],))


async def memory_embedding(request, user, data):
    state = request.app.state
    async with state.db.connection() as conn:
        await require_project(conn, user["id"], data.project_id)
    if not await state.limits.take(f"memory-write:{user['id']}", 30):
        raise HTTPException(429, "Try saving memory again in a minute.")
    try:
        embedding, = await state.embedder.encode([f"{data.title}\n{data.content}"])
    except EmbeddingError as exc:
        raise HTTPException(503, str(exc)) from exc
    return embedding


@router.post("/memories", status_code=201)
async def create_memory(data: MemoryInput, request: Request, user=Depends(current_user)):
    embedding = await memory_embedding(request, user, data)
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], data.project_id)
        return await one(conn, f"""
            INSERT INTO memories (id, user_id, title, content, category, project_id, embedding)
            VALUES (%s, %s, %s, %s, %s, %s, %s::vector) RETURNING {MEMORY_PUBLIC}
        """, (uuid4(), user["id"], data.title, data.content, data.category, data.project_id, embedding))


@router.put("/memories/{memory_id}")
async def update_memory(memory_id: UUID, data: MemoryInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        if not await one(conn, "SELECT id FROM memories WHERE user_id = %s AND id = %s", (user["id"], memory_id)):
            raise HTTPException(404, "Memory not found.")
    embedding = await memory_embedding(request, user, data)
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], data.project_id)
        row = await one(conn, f"""
            UPDATE memories SET title = %s, content = %s, category = %s, project_id = %s, embedding = %s::vector,
                source_message_id = NULL, updated_at = now() WHERE user_id = %s AND id = %s RETURNING {MEMORY_PUBLIC}
        """, (data.title, data.content, data.category, data.project_id, embedding, user["id"], memory_id))
    if not row:
        raise HTTPException(404, "Memory not found.")
    return row


@router.delete("/memories/{memory_id}", status_code=204)
async def delete_memory(memory_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        result = await conn.execute("DELETE FROM memories WHERE user_id = %s AND id = %s", (user["id"], memory_id))
        if not result.rowcount:
            raise HTTPException(404, "Memory not found.")


def parse_document(data, extension):
    if extension in TEXT_TYPES:
        return extract_text(data, extension)
    try:
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("extract.py")), extension],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=18,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={key: value for key, value in os.environ.items() if key.upper() in {"SYSTEMROOT", "WINDIR", "PATH"}},
        )
    except subprocess.TimeoutExpired as exc:
        raise DocumentError("The document took too long to parse. Try a smaller file.") from exc
    if result.returncode == 2:
        raise DocumentError(result.stdout.decode())
    if result.returncode:
        raise DocumentError("The document is corrupt or exceeded the parser limits.")
    return result.stdout.decode()


def split_text(text, size=1150, overlap=150):
    position = 0
    while position < len(text):
        end = min(position + size, len(text))
        if end < len(text):
            boundary = max(text.rfind("\n", position + size // 2, end),
                           text.rfind(" ", position + size // 2, end))
            if boundary >= 0:
                end = boundary + 1
        chunk = text[position:end].strip()
        if chunk:
            yield chunk
        if end == len(text):
            break
        position = end - overlap


@router.get("/documents")
async def documents(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, f"SELECT {DOCUMENT_PUBLIC} FROM documents WHERE user_id = %s ORDER BY created_at DESC",
                          (user["id"],))


@router.get("/documents/{document_id}")
async def document(document_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        row = await one(conn, f"SELECT {DOCUMENT_PUBLIC} FROM documents WHERE user_id = %s AND id = %s",
                        (user["id"], document_id))
        if not row:
            raise HTTPException(404, "Document not found.")
        row["chunks"] = await many(conn, """
            SELECT position, body FROM document_chunks WHERE document_id = %s ORDER BY position
        """, (document_id,))
    return row


@router.post("/documents", status_code=201)
async def upload_document(
    request: Request, file: UploadFile = File(), project_id: UUID | None = Form(default=None),
    conversation_id: UUID | None = Form(default=None), user=Depends(current_user),
):
    state = request.app.state
    if not await state.limits.take(f"document:{user['id']}", 10):
        raise HTTPException(429, "Try uploading again in a minute.")
    async with state.db.connection() as conn:
        await require_project(conn, user["id"], project_id)
        if conversation_id:
            thread = await require_thread(conn, user["id"], conversation_id)
            if thread["project_id"] != project_id:
                raise HTTPException(422, "The conversation and document must belong to the same project.")
    raw_name = PurePosixPath((file.filename or "").replace("\\", "/")).name
    filename = "".join(c for c in raw_name if not unicodedata.category(c).startswith("C")).strip()
    extension = PurePosixPath(filename).suffix.lower()
    if not filename or len(filename) > 200 or extension not in TEXT_TYPES | {".pdf", ".docx"}:
        raise HTTPException(415, "Upload a PDF, DOCX, TXT, Markdown, CSV, or supported source file.")
    limit_mib = state.settings.max_upload_mib
    max_upload = limit_mib * 1024 * 1024
    data = await file.read(max_upload + 1)
    await file.close()
    if len(data) > max_upload:
        raise HTTPException(413, f"Documents must be {limit_mib} MiB or smaller.")
    try:
        async with state.document_slots:
            text = await asyncio.to_thread(parse_document, data, extension)
    except DocumentError as exc:
        raise HTTPException(422, str(exc)) from exc
    chunks = list(split_text(text))
    try:
        embeddings = await state.embedder.encode(chunks)
    except EmbeddingError as exc:
        raise HTTPException(503, str(exc)) from exc
    document_id = uuid4()
    async with state.db.connection() as conn:
        await require_project(conn, user["id"], project_id)
        if conversation_id:
            await require_thread(conn, user["id"], conversation_id)
        row = await one(conn, f"""
            INSERT INTO documents (id, user_id, project_id, conversation_id, filename, size_bytes, chunk_count)
            VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING {DOCUMENT_PUBLIC}
        """, (document_id, user["id"], project_id, conversation_id, filename, len(data), len(chunks)))
        async with conn.cursor() as cursor:
            await cursor.executemany("""
                INSERT INTO document_chunks (document_id, position, body, embedding) VALUES (%s, %s, %s, %s::vector)
            """, [(document_id, index, chunk, embedding)
                  for index, (chunk, embedding) in enumerate(zip(chunks, embeddings, strict=True))])
    return row


@router.delete("/documents/{document_id}", status_code=204)
async def delete_document(document_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        result = await conn.execute("DELETE FROM documents WHERE user_id = %s AND id = %s",
                                    (user["id"], document_id))
        if not result.rowcount:
            raise HTTPException(404, "Document not found.")


@router.get("/usage")
async def usage(request: Request, days: int = Query(default=30, ge=1, le=365), user=Depends(current_user)):
    filter_sql = "user_id = %s AND created_at >= now() - %s * interval '1 day'"
    params = (user["id"], days)
    aggregate = """
        count(*) AS requests, coalesce(sum(input_tokens), 0) AS input_tokens,
        coalesce(sum(output_tokens), 0) AS output_tokens, sum(estimated_cost) AS estimated_cost,
        count(*) FILTER (WHERE estimated_cost IS NULL) AS unpriced_requests,
        count(*) FILTER (WHERE tokens_estimated) AS estimated_token_requests,
        coalesce(round(avg(latency_ms))::integer, 0) AS latency_ms,
        count(*) FILTER (WHERE fallback) AS fallbacks
    """
    async with request.app.state.db.connection() as conn:
        totals = await one(conn, f"SELECT {aggregate} FROM usage_events WHERE {filter_sql}", params)
        models = await many(conn, f"""
            SELECT provider, model, {aggregate} FROM usage_events WHERE {filter_sql}
            GROUP BY provider, model ORDER BY requests DESC LIMIT 100
        """, params)
        events = await many(conn, f"""
            SELECT id, provider, model, status, latency_ms, input_tokens, output_tokens, tokens_estimated,
                estimated_cost, fallback, created_at FROM usage_events WHERE {filter_sql}
            ORDER BY created_at DESC LIMIT 50
        """, params)
    return {"days": days, "totals": totals, "models": models, "events": events}

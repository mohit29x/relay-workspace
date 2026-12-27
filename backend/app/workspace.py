import asyncio
import os
import subprocess
import sys
import unicodedata
from datetime import date
from pathlib import Path, PurePosixPath
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from psycopg.types.json import Jsonb

from .auth import current_user
from .db import many, one
from .extract import DocumentError, extract_text
from .memory import EmbeddingError, summarize
from .models import BranchInput, ConversationInput, MemoryInput, ProjectInput, PromptTemplateInput, Rename

router = APIRouter(prefix="/api")
PROJECT_PUBLIC = "id, name, description, instructions, preferred_model, created_at, updated_at"
THREAD_PUBLIC = "id, title, project_id, created_at, updated_at, parent_id"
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
                        q: str = Query(default="", max_length=160),
                        model: str = Query(default="", max_length=150),
                        website: str = Query(default="", max_length=100),
                        updated_from: date | None = None, updated_through: date | None = None,
                        timezone: str = Query(default="UTC", max_length=64),
                        user=Depends(current_user)):
    search = q.strip().lower()
    if updated_from and updated_through and updated_from > updated_through:
        raise HTTPException(422, "The start date must be on or before the end date.")
    async with request.app.state.db.connection() as conn:
        await require_project(conn, user["id"], project_id)
        if (updated_from or updated_through) and timezone != "UTC":
            if not await one(conn, "SELECT 1 FROM pg_timezone_names WHERE name = %s", (timezone,)):
                raise HTTPException(422, "Choose a valid time zone.")
        if not any((search, model, website, updated_from, updated_through)):
            return await many(conn, f"""
                SELECT {THREAD_PUBLIC} FROM conversations
                WHERE user_id = %s AND (%s::uuid IS NULL OR project_id = %s)
                ORDER BY updated_at DESC LIMIT 150
            """, (user["id"], project_id, project_id))
        return await many(conn, f"""
            WITH filters AS (
                SELECT %s::text AS search, %s::text AS model, %s::text AS website,
                    %s::date AS from_date, %s::date AS through_date, %s::text AS zone
            )
            SELECT {THREAD_PUBLIC}, matching.snippet
            FROM conversations c CROSS JOIN filters f
            LEFT JOIN LATERAL (
                SELECT substring(m.content FROM greatest(1, strpos(lower(m.content), f.search) - 42)
                    FOR 180) AS snippet
                FROM messages m WHERE m.conversation_id = c.id
                    AND (
                        (f.search <> '' AND strpos(lower(m.content), f.search) > 0)
                        OR (f.search = '' AND (
                            (f.model = '' AND f.website = '')
                            OR (f.model <> '' AND m.provider IS DISTINCT FROM 'Imported' AND strpos(lower(m.model), f.model) > 0)
                            OR (f.website <> '' AND m.provider = 'Imported' AND strpos(lower(m.model), f.website) > 0)
                        ))
                    )
                ORDER BY m.sequence DESC LIMIT 1
            ) matching ON true
            WHERE c.user_id = %s AND (%s::uuid IS NULL OR c.project_id = %s)
                AND (f.search = '' OR strpos(lower(c.title), f.search) > 0 OR matching.snippet IS NOT NULL)
                AND (f.from_date IS NULL OR c.updated_at >= (f.from_date::timestamp AT TIME ZONE f.zone))
                AND (f.through_date IS NULL OR f.through_date = DATE '9999-12-31'
                     OR c.updated_at < ((CASE WHEN f.through_date < DATE '9999-12-31' THEN f.through_date + 1 END)::timestamp AT TIME ZONE f.zone))
                AND (f.model = '' OR EXISTS (
                    SELECT 1 FROM messages m WHERE m.conversation_id = c.id
                        AND m.provider IS DISTINCT FROM 'Imported' AND strpos(lower(m.model), f.model) > 0
                ))
                AND (f.website = '' OR EXISTS (
                    SELECT 1 FROM messages m WHERE m.conversation_id = c.id
                        AND m.provider = 'Imported' AND strpos(lower(m.model), f.website) > 0
                ))
            ORDER BY c.updated_at DESC LIMIT 150
        """, (search, model.strip().lower(), website.strip().lower(), updated_from, updated_through, timezone,
              user["id"], project_id, project_id))


async def insert_conversation(conn, user_id, data: ConversationInput):
    await require_project(conn, user_id, data.project_id)
    return await one(conn, f"""
        INSERT INTO conversations (id, user_id, project_id, title) VALUES (%s, %s, %s, %s)
        RETURNING {THREAD_PUBLIC}
    """, (uuid4(), user_id, data.project_id, data.title))


@router.post("/conversations", status_code=201)
async def create_conversation(data: ConversationInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await insert_conversation(conn, user["id"], data)


@router.get("/conversations/{thread_id}")
async def conversation(thread_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        thread = await require_thread(conn, user["id"], thread_id)
        messages = await many(conn, """
            SELECT m.id, m.role, m.content, m.provider, m.model, m.status, m.created_at, m.sources, m.timing,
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


@router.post("/conversations/{thread_id}/branches", status_code=201)
async def branch_conversation(thread_id: UUID, data: BranchInput, request: Request, user=Depends(current_user)):
    state = request.app.state
    owner = user["id"]
    if not await state.limits.take(f"branch:{owner}", 10):
        raise HTTPException(429, "Try creating another branch in a minute.")
    async with state.db.connection() as conn:
        source = await require_thread(conn, owner, thread_id, lock=True)
        if source["generation_active"]:
            raise HTTPException(409, "Stop the active response before branching.")
        point = await one(conn, "SELECT sequence FROM messages WHERE conversation_id = %s AND id = %s",
                          (thread_id, data.message_id))
        if not point:
            raise HTTPException(404, "Message not found in this conversation.")
        keep_summary = source["summarized_through"] <= point["sequence"]
        messages = await many(conn, """
            SELECT m.*, ARRAY(SELECT document_id FROM message_documents WHERE message_id = m.id) AS documents
            FROM messages m WHERE conversation_id = %s AND sequence <= %s ORDER BY sequence
        """, (thread_id, point["sequence"]))
        branch = await one(conn, f"""
            INSERT INTO conversations (id, user_id, project_id, title, parent_id, summary)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING {THREAD_PUBLIC}
        """, (uuid4(), owner, source["project_id"], f"{source['title'][:89]} (branch)", thread_id,
              source["summary"] if keep_summary else ""))
        document_ids = {document for message in messages for document in message["documents"]}
        document_ids.update(UUID(item["document_id"]) for message in messages for item in message["sources"])
        documents = await many(conn, """
            SELECT id, conversation_id FROM documents WHERE user_id = %s AND id = ANY(%s::uuid[])
            AND project_id IS NOT DISTINCT FROM %s::uuid AND (conversation_id IS NULL OR conversation_id = %s)
            FOR KEY SHARE
        """, (owner, list(document_ids), source["project_id"], thread_id))
        document_map = {}
        for document in documents:
            original = document["id"]
            if document["conversation_id"] is None:
                document_map[original] = original
                continue
            copied = uuid4()
            await conn.execute("""
                INSERT INTO documents (id, user_id, project_id, conversation_id, filename, size_bytes, chunk_count)
                SELECT %s, user_id, project_id, %s, filename, size_bytes, chunk_count FROM documents WHERE id = %s
            """, (copied, branch["id"], original))
            await conn.execute("""
                INSERT INTO document_chunks (document_id, position, body, embedding)
                SELECT %s, position, body, embedding FROM document_chunks WHERE document_id = %s
            """, (copied, original))
            document_map[original] = copied
        summarized_message_id = None
        async with conn.cursor() as cursor:
            copies = []
            attachments = []
            for message in messages:
                message_id = uuid4()
                if keep_summary and message["sequence"] <= source["summarized_through"]:
                    summarized_message_id = message_id
                sources = [{**item, "document_id": str(document_map[UUID(item["document_id"])])}
                           for item in message["sources"] if UUID(item["document_id"]) in document_map]
                copies.append((message_id, branch["id"], message["role"], message["content"], message["provider"],
                               message["model"], Jsonb(sources), message["status"], message["created_at"],
                               Jsonb(message["timing"]) if message["timing"] else None))
                attachments.extend((message_id, document_map[item]) for item in message["documents"] if item in document_map)
            await cursor.executemany("""
                INSERT INTO messages (id, conversation_id, role, content, provider, model, sources, status, created_at, timing)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """, copies)
            if attachments:
                await cursor.executemany("INSERT INTO message_documents VALUES (%s, %s)", attachments)
        if summarized_message_id:
            await conn.execute("""
                UPDATE conversations SET summarized_through = (SELECT sequence FROM messages WHERE id = %s)
                WHERE id = %s
            """, (summarized_message_id, branch["id"]))
        await summarize(conn, branch["id"])
        return branch


@router.get("/prompt-templates")
async def prompt_templates(request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        return await many(conn, "SELECT id, title, content FROM prompt_templates WHERE user_id = %s ORDER BY lower(title), id",
                          (user["id"],))


@router.post("/prompt-templates", status_code=201)
async def create_template(data: PromptTemplateInput, request: Request, user=Depends(current_user)):
    state = request.app.state
    async with state.db.connection() as conn:
        await one(conn, "SELECT id FROM users WHERE id = %s FOR UPDATE", (user["id"],))
        count = await one(conn, "SELECT count(*) FROM prompt_templates WHERE user_id = %s", (user["id"],))
        if count["count"] >= 100:
            raise HTTPException(409, "You can save up to 100 prompt templates.")
        return await one(conn, """
            INSERT INTO prompt_templates VALUES (%s, %s, %s, %s) RETURNING id, title, content
        """, (uuid4(), user["id"], data.title, data.content))


@router.put("/prompt-templates/{template_id}")
async def update_template(template_id: UUID, data: PromptTemplateInput, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        row = await one(conn, """
            UPDATE prompt_templates SET title = %s, content = %s WHERE id = %s AND user_id = %s
            RETURNING id, title, content
        """, (data.title, data.content, template_id, user["id"]))
        if not row:
            raise HTTPException(404, "Prompt template not found.")
        return row


@router.delete("/prompt-templates/{template_id}", status_code=204)
async def delete_template(template_id: UUID, request: Request, user=Depends(current_user)):
    async with request.app.state.db.connection() as conn:
        deleted = await conn.execute("DELETE FROM prompt_templates WHERE id = %s AND user_id = %s",
                                     (template_id, user["id"]))
        if not deleted.rowcount:
            raise HTTPException(404, "Prompt template not found.")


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
    except EmbeddingError:
        return None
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
    keep = {
        "SYSTEMROOT", "WINDIR", "PATH", "PYTHONPATH", "PYTHONHOME", "PYTHONUTF8",
        "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "VIRTUAL_ENV", "TMP", "TEMP", "TMPDIR",
    }
    try:
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("extract.py")), extension],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=18,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={key: value for key, value in os.environ.items() if key.upper() in keep},
        )
    except subprocess.TimeoutExpired as exc:
        raise DocumentError("The document took too long to parse. Try a smaller file.") from exc
    if result.returncode == 2:
        raise DocumentError(result.stdout.decode("utf-8", errors="replace"))
    if result.returncode:
        raise DocumentError("The document is corrupt or exceeded the parser limits.")
    return result.stdout.decode("utf-8", errors="replace")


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

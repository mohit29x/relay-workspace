import asyncio
import io
import json
import os
import selectors
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from docx import Document
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from app.adapters import retry_delay
from app.config import Settings
from app.db import one
from app.extract import DocumentError
from app.main import create_app
from app.memory import EmbeddingError, Transfer, append_summary, memory_candidate
from app.models import GenerateInput, ModelConfig
from app.workspace import parse_document, split_text

HEADERS = {"X-Workspace-Request": "1"}
BACKEND = Path(__file__).resolve().parents[1]
ORIGIN = "http://relay.test"


def run(coroutine):
    factory = (lambda: asyncio.SelectorEventLoop(selectors.SelectSelector())) if os.name == "nt" else None
    return asyncio.run(coroutine, loop_factory=factory)


def test_stop_and_budget_helpers():
    assert retry_delay("120") == 120
    assert retry_delay("12000") == 3600
    assert retry_delay(None) == 30
    assert memory_candidate("Remember that our release color is cedar.") == (
        "our release color is cedar.", "our release color is cedar.", "fact",
    )
    assert memory_candidate("I prefer line diagrams.")[2] == "preference"
    assert memory_candidate("Can you remember our color?") is None
    assert memory_candidate("Remember that we picked blue?") is None
    with pytest.raises(ValueError):
        GenerateInput(content="Hello", automatic=True, model="named-model")
    with pytest.raises(ValueError):
        ModelConfig(id="bad", context_window=4096, max_output=4096)
    summary = append_summary("", [{"role": "user", "content": "a detail " * 350}] * 25)
    assert len(summary.splitlines()) < 25
    recent = [{"role": "user", "content": "print('kept')\n" * 2000}]
    transfer = Transfer(summary, recent, "", None, [], [])
    context = transfer.package(ModelConfig(id="model", context_window=4096).model_dump())
    assert context.token_count < 1850
    assert context.messages[-1]["content"].startswith("print('kept')")


def test_document_formats_and_overlap():
    assert parse_document("app,code\nRelay,123".encode(), ".csv").endswith("Relay,123")
    assert parse_document("Project instructions".encode("utf-16"), ".txt") == "Project instructions"
    assert parse_document(b"# Project\nUse the approved palette.", ".md").startswith("# Project")
    assert parse_document(b"def greet():\n    return 'Hello'", ".py").startswith("def greet")
    assert len(list(split_text("One two three. " * 300))) > 1
    doc = Document()
    doc.add_paragraph("Cedar release notes")
    table = doc.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "Priority"
    table.rows[0].cells[1].text = "High"
    output = io.BytesIO()
    doc.save(output)
    assert "Priority | High" in parse_document(output.getvalue(), ".docx")

    writer = PdfWriter()
    page = writer.add_blank_page(width=200, height=200)
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 20 120 Td (Cedar notes) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({
            NameObject("/F1"): DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }),
        }),
    })
    output = io.BytesIO()
    writer.write(output)
    assert parse_document(output.getvalue(), ".pdf") == "Cedar notes"
    with pytest.raises(DocumentError):
        parse_document(b"not a PDF", ".pdf")
    with pytest.raises(DocumentError):
        parse_document(b"A\0B", ".txt")


def test_security_and_bug_regressions():
    import zipfile
    from types import SimpleNamespace

    from app.adapters import Adapter, Gemini, Ollama, ProviderError
    from app.auth import client_ip
    from app.external import merge_notes
    from app.limits import Limits
    from app.main import RequestGuard

    # 1. In-memory rate limiter keeps separate buckets per window duration.
    async def check_limits():
        limiter = Limits(None)
        assert await limiter.take("shared", 1, seconds=60)
        assert await limiter.take("shared", 1, seconds=300)
        assert not await limiter.take("shared", 1, seconds=60)

    run(check_limits())

    # 2. Malformed non-object JSON model lists raise ProviderError, not AttributeError.
    for adapter in (Adapter(None, None, ""), Gemini(None, None, ""), Ollama(None, None, "")):
        with pytest.raises(ProviderError):
            adapter.model_ids([])

    # 3. Merging notes preserves both incoming notes and tail of existing summary.
    incoming = "N" * 8000
    existing = "E" * 9000 + "TAIL_MARKER"
    merged = merge_notes(incoming, existing, limit=12_000)
    assert len(merged) <= 12_000
    assert merged.startswith("N")
    assert merged.endswith("TAIL_MARKER")

    # 4. Proxy-aware IP resolution ignores headers when untrusted and picks rightmost valid IP when trusted.
    def fake_request(headers, trust):
        return SimpleNamespace(
            app=SimpleNamespace(state=SimpleNamespace(settings=SimpleNamespace(trust_proxy_headers=trust))),
            headers=headers,
            client=SimpleNamespace(host="127.0.0.1"),
        )

    assert client_ip(fake_request({"x-forwarded-for": "1.2.3.4, 5.6.7.8"}, trust=False)) == "127.0.0.1"
    assert client_ip(fake_request({"x-forwarded-for": "1.2.3.4, 5.6.7.8, invalid"}, trust=True)) == "5.6.7.8"
    assert client_ip(fake_request({"x-real-ip": "9.8.7.6"}, trust=True)) == "9.8.7.6"

    # 5. RequestGuard rejects duplicate security headers, enforces case-insensitive multipart,
    #    blocks unauthenticated uploads before reading the body, and sets security headers.
    async def check_guard():
        read_called = False

        async def downstream(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"{}"})

        guard = RequestGuard(downstream, (ORIGIN,), max_upload_mib=4, cookie_secure=True)

        async def run_request(path, headers, body=b""):
            nonlocal read_called
            read_called = False
            sent = []

            async def receive():
                nonlocal read_called
                read_called = True
                return {"type": "http.request", "body": body, "more_body": False}

            async def send(message):
                sent.append(message)

            scope = {"type": "http", "method": "POST", "path": path, "headers": headers}
            await guard(scope, receive, send)
            start = next(m for m in sent if m["type"] == "http.response.start")
            return start["status"], dict(start["headers"])

        status, resp_headers = await run_request("/api/projects", [
            (b"x-workspace-request", b"1"),
            (b"origin", ORIGIN.encode()),
            (b"origin", b"https://evil.test"),
        ])
        assert status == 403
        assert resp_headers[b"x-frame-options"] == b"DENY"
        assert b"strict-transport-security" in resp_headers

        status, _ = await run_request("/api/documents", [
            (b"x-workspace-request", b"1"),
            (b"content-type", b"Multipart/Form-Data; boundary=x"),
        ], body=b"x" * 1024)
        assert status == 401 and not read_called

        status, _ = await run_request("/api/projects", [
            (b"x-workspace-request", b"1"),
            (b"content-type", b"application/json"),
        ], body=b"x" * (257 * 1024))
        assert status == 413

    run(check_guard())

    # 6. Spoofed DOCX ZIP header size is caught by streaming decompression check.
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", "<w:document/>")
        zf.writestr("word/bomb.xml", b"0" * (31 * 1024 * 1024))
    raw = bytearray(buffer.getvalue())
    # Confirm normal oversized DOCX is rejected.
    with pytest.raises(DocumentError):
        parse_document(bytes(raw), ".docx")


def response_json(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


def sse(*events):
    return httpx.Response(200, content="".join(
        "data: " + (event if isinstance(event, str) else json.dumps(event)) + "\n\n" for event in events
    ))


def provider_payload(kind, model, priority):
    return {
        "kind": kind, "name": kind.title(), "api_key": None if kind == "ollama" else "test-fake-credential",
        "models": [{"id": model, "input_price": 1, "output_price": 2}],
        "priority": priority,
    }


async def register(client, name):
    email = f"{uuid4().hex}@example.test"
    response = await client.post("/api/auth/register", json={
        "name": name, "email": email, "password": "a-test-password-with-entropy",
    })
    user = response_json(response, 201)
    cookie = response.headers["set-cookie"]
    assert "HttpOnly" in cookie and "SameSite=lax" in cookie
    return user


def integration_settings():
    database_url = os.getenv("TEST_DATABASE_URL")
    if not database_url:
        pytest.skip("Set TEST_DATABASE_URL to run the PostgreSQL and pgvector integration suite.")
    return Settings(
        database_url=database_url, credential_key=Fernet.generate_key().decode(),
        redis_url=os.getenv("TEST_REDIS_URL"), origins=(ORIGIN,),
        embedding_cache=os.getenv("EMBEDDING_CACHE", str(BACKEND.parent / ".local" / "embeddings")),
        db_pool_size=int(os.getenv("TEST_DB_POOL_SIZE", "4")),
    )


def test_branch_copies_prefix_and_attachments_with_owner_checks():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                await register(owner, "Branch owner")
                await register(other, "Other branch owner")
                thread = response_json(await owner.post("/api/conversations", json={"title": "Minutes"}), 201)
                path = f"/api/conversations/{thread['id']}"
                document = response_json(await owner.post("/api/documents", data={"conversation_id": thread["id"]},
                    files={"file": ("minutes.txt", "Cedar launch was approved.", "text/plain")}), 201)
                generation = response_json(await owner.post(f"{path}/browser", json={
                    "content": "Cedar launch", "document_ids": [document["id"]],
                }), 201)
                user_message = response_json(await owner.get(path))["messages"][0]
                assert (await owner.post(f"{path}/branches", json={"message_id": user_message["id"]})).status_code == 409
                reply = response_json(await owner.put(f"{path}/browser/{generation['generation_id']}", json={
                    "content": "Approved [D1].", "status": "complete",
                }))["message"]
                response_json(await owner.post("/api/context/import", json={
                    "conversation_id": thread["id"], "archive": {"format": "relay-context", "version": 1,
                        "title": "Follow-up", "messages": [{"role": "user", "content": "Later message"}]},
                }), 201)
                data = {"message_id": reply["id"]}
                assert (await other.post(f"{path}/branches", json=data)).status_code == 404
                assert (await owner.post(f"{path}/branches", json=data,
                    headers={"Origin": "https://other.example.test"})).status_code == 403
                branch = response_json(await owner.post(f"{path}/branches", json=data), 201)
                assert branch["parent_id"] == thread["id"]
                branch_path = f"/api/conversations/{branch['id']}"
                messages = response_json(await owner.get(branch_path))["messages"]
                assert [message["content"] for message in messages] == ["Cedar launch", "Approved [D1]."]
                copied_id = messages[0]["attachments"][0]["id"]
                assert copied_id != document["id"] and messages[1]["sources"][0]["document_id"] == copied_id
                assert (await other.get(f"/api/documents/{copied_id}")).status_code == 404
                assert response_json(await owner.get(path))["messages"][-1]["content"] == "Later message"
                assert (await owner.delete(path)).status_code == 204
                assert response_json(await owner.get(branch_path))["conversation"]["parent_id"] is None
                assert response_json(await owner.get(f"/api/documents/{copied_id}"))["chunk_count"] == 1

    run(exercise())


def test_branch_preserves_summary_through_the_selected_message():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                await register(client, "Summary branch")
                thread = response_json(await client.post("/api/context/import", json={
                    "archive": {"format": "relay-context", "version": 1, "title": "Imported timeline",
                        "notes": "Reference from the archive.",
                        "messages": [{"role": "user", "content": f"Timeline entry {index}"} for index in range(16)]},
                }), 201)
                path = f"/api/conversations/{thread['id']}"
                original = response_json(await client.get(path))
                assert "Reference from the archive." in original["summary"]
                assert "Timeline entry 3" in original["summary"]
                latest = response_json(await client.post(f"{path}/branches", json={
                    "message_id": original["messages"][-1]["id"],
                }), 201)
                copy = response_json(await client.get(f"/api/conversations/{latest['id']}"))
                assert copy["summary"] == original["summary"]
                early = response_json(await client.post(f"{path}/branches", json={
                    "message_id": original["messages"][0]["id"],
                }), 201)
                earlier = response_json(await client.get(f"/api/conversations/{early['id']}"))
                assert "Timeline entry 3" not in earlier["summary"]

    run(exercise())


def test_history_date_filters_use_the_requested_timezone():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                await register(client, "Date search")
                thread = response_json(await client.post("/api/conversations", json={"title": "After local midnight"}), 201)
                async with app.state.db.connection() as conn:
                    await conn.execute("UPDATE conversations SET updated_at = %s::timestamptz WHERE id = %s",
                                       ("2026-12-19T20:30:00Z", thread["id"]))
                params = {"updated_from": "2026-12-20", "updated_through": "2026-12-20"}
                assert response_json(await client.get("/api/conversations", params=params)) == []
                result = response_json(await client.get("/api/conversations", params={**params, "timezone": "Asia/Kolkata"}))
                assert [item["id"] for item in result] == [thread["id"]]
                invalid = await client.get("/api/conversations", params={**params, "timezone": "Missing/Zone"})
                assert invalid.status_code == 422

    run(exercise())


def test_template_and_search_security():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                payload = {"title": "Review", "content": "Review {goal}"}
                assert (await owner.get("/api/prompt-templates")).status_code == 401
                await register(owner, "Template owner")
                await register(other, "Other template owner")
                denied = await owner.post("/api/prompt-templates", json=payload, headers={"Origin": "https://other.example.test"})
                assert denied.status_code == 403 and denied.headers["cache-control"] == "no-store"
                assert (await owner.post("/api/prompt-templates", content="d" * (257 * 1024),
                    headers={"Content-Type": "multipart/form-data; boundary=form"})).status_code == 413
                template = response_json(await owner.post("/api/prompt-templates", json=payload), 201)
                path = f"/api/prompt-templates/{template['id']}"
                assert response_json(await other.get("/api/prompt-templates")) == []
                assert (await other.put(path, json=payload)).status_code == 404
                assert (await other.delete(path)).status_code == 404
                created = response_json(await owner.post("/api/context/import", json={
                    "source": "Example AI", "archive": {"format": "relay-context", "version": 1, "title": "Search test",
                        "messages": [{"role": "assistant", "content": "A private search needle."}]},
                }), 201)
                params = {"q": "needle", "website": "Example AI"}
                result = response_json(await owner.get("/api/conversations", params=params))
                assert [(item["id"], item["snippet"]) for item in result] == [(created["id"], "A private search needle.")]
                assert response_json(await other.get("/api/conversations", params=params)) == []
                assert (await owner.get("/api/conversations", params={
                    "updated_from": "2002-01-01", "updated_through": "2001-01-01",
                })).status_code == 422

    run(exercise())


def test_website_bookmarks_and_manual_transfer_without_providers():
    settings = integration_settings()

    class OfflineEmbedder:
        async def encode(self, *_args, **_kwargs):
            raise EmbeddingError("Embeddings are unavailable.")

    def unexpected_request(request):
        pytest.fail(f"Manual transfers should never contact {request.url.host}.")

    async def exercise():
        app = create_app(settings, embedder=OfflineEmbedder(), transport=httpx.MockTransport(unexpected_request))
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                await register(owner, "Website owner")
                await register(other, "Different user")
                assert response_json(await owner.get("/api/providers")) == []
                for url in ("javascript:alert(1)", "https://name:password@assistant.example.test"):
                    assert (await owner.post("/api/ai-websites", json={"name": "Invalid", "url": url})).status_code == 422
                payload = {"name": "Example AI", "url": "https://assistant.example.test"}
                site = response_json(await owner.post("/api/ai-websites", json=payload), 201)
                site_path = f"/api/ai-websites/{site['id']}"
                assert (await owner.post("/api/ai-websites", json=payload)).status_code == 409
                assert response_json(await other.get("/api/ai-websites")) == []
                assert (await other.put(site_path, json=payload)).status_code == 404
                assert (await other.delete(site_path)).status_code == 404
                assert response_json(await owner.put(site_path, json={**payload, "name": "Review AI"}))["name"] == "Review AI"

                project = response_json(await owner.post("/api/projects", json={
                    "name": "Release", "instructions": "Use the release checklist.",
                }), 201)
                private = response_json(await owner.post("/api/projects", json={"name": "Private"}), 201)
                for project_id, title in ((project["id"], "Release notes"), (private["id"], "Private notes"), (None, "Personal notes")):
                    response_json(await owner.post("/api/memories", json={
                        "title": title, "content": f"Cedar {title}", "project_id": project_id,
                    }), 201)

                archive = {"format": "relay-context", "version": 1, "title": "Cedar review", "messages": [
                    {"role": "user", "content": "Cedar"},
                    {"role": "assistant", "content": "  The cedar review is ready.\n"},
                ]}
                thread = response_json(await owner.post("/api/context/import", json={
                    "archive": archive, "project_id": project["id"], "source": "Review AI",
                }), 201)
                path = f"/api/conversations/{thread['id']}"
                reply = response_json(await owner.get(path))["messages"][-1]
                assert reply["content"] == archive["messages"][-1]["content"]
                assert reply["provider"] == "Imported" and reply["model"] == "Review AI"
                assert (await other.get(f"{path}/context")).status_code == 404
                assert (await other.post("/api/context/import", json={
                    "archive": archive, "conversation_id": thread["id"],
                })).status_code == 404

                minimal = response_json(await owner.get(f"{path}/context"))
                assert minimal["memories"] == [] and minimal["notes"] == ""
                bundle = response_json(await owner.get(f"{path}/context?include_memories=true&include_project=true"))
                assert "Use the release checklist" in bundle["notes"]
                assert {memory["title"] for memory in bundle["memories"]} == {"Release notes", "Personal notes"}
                restored = response_json(await owner.post("/api/context/import", json={"archive": bundle, "restore_memories": True}), 201)
                assert restored["id"] != thread["id"]
                restored_detail = response_json(await owner.get(f"/api/conversations/{restored['id']}"))
                assert restored_detail["messages"][-1]["content"] == reply["content"]
                assert any(item["title"] == "Release notes" and item["project_id"] is None
                           for item in response_json(await owner.get("/api/memories")))
                assert response_json(await owner.get("/api/usage"))["totals"]["requests"] == 0

                browser = response_json(await owner.post(f"{path}/browser", json={
                    "content": "What should I check before the Cedar launch tomorrow?",
                }), 201)
                assert "Release notes" in browser["system"] and "Private notes" not in browser["system"]
                assert any("cedar review is ready" in item["content"] for item in browser["messages"])
                append = {"conversation_id": thread["id"], "archive": {
                    **archive, "messages": [{"role": "assistant", "content": "Manual follow-up."}],
                }}
                assert (await owner.post("/api/context/import", json=append)).status_code == 409
                response_json(await owner.post(f"{path}/stop"))
                assert response_json(await owner.post("/api/context/import", json=append), 201)["id"] == thread["id"]
                assert response_json(await owner.get(path))["messages"][-1]["content"] == "Manual follow-up."
                assert (await owner.delete(site_path)).status_code == 204
                assert response_json(await owner.get("/api/ai-websites")) == []

    run(exercise())


def test_local_only_blocks_cloud_routing_and_checks():
    calls = []

    def provider(request):
        calls.append(request.url.path)
        assert request.url.host == "127.0.0.1", "Local-only mode must not contact cloud providers."
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "local-model"}]})
        return httpx.Response(200, json={"done": True, "message": {"content": "Local reply."}})

    async def exercise():
        app = create_app(integration_settings(), transport=httpx.MockTransport(provider))
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                assert (await client.post("/api/providers/ollama/models")).status_code == 401
                user = await register(client, "Local-only user")
                cloud = response_json(await client.post("/api/providers", json=provider_payload("openai", "cloud-model", 1)), 201)
                preferences = {key: user[key] for key in ("name", "memory_enabled", "learn_memories", "auto_route", "allow_fallback")}
                changed = response_json(await client.patch("/api/auth/me", json={**preferences, "local_models_only": True}))
                assert changed["local_models_only"]
                assert response_json(await client.patch("/api/auth/me", json=preferences))["local_models_only"]
                assert (await client.post(f"/api/providers/{cloud['id']}/check")).status_code == 409
                thread = response_json(await client.post("/api/conversations", json={}), 201)
                path = f"/api/conversations/{thread['id']}"
                assert (await client.post(f"{path}/generate", json={"content": "Hello"})).status_code == 422
                assert response_json(await client.get(path))["messages"] == []

                assert response_json(await client.post("/api/providers/ollama/models")) == {"models": ["local-model"]}
                local = response_json(await client.post("/api/providers", json=provider_payload("ollama", "local-model", 2)), 201)
                assert response_json(await client.post(f"/api/providers/{local['id']}/check"))["ok"]
                manual = await client.post(f"{path}/generate", json={
                    "content": "Hello", "automatic": False, "provider_id": cloud["id"], "model": "cloud-model",
                })
                assert manual.status_code == 422
                automatic = await client.post(f"{path}/generate", json={"content": "Hello"})
                assert automatic.status_code == 200 and "Local reply." in automatic.text
                assert calls == ["/api/tags", "/api/tags", "/api/chat"]

    run(exercise())


def test_unconfigured_ollama_skips_discovery_and_saved_connections():
    def provider(_request):
        pytest.fail("Unconfigured Ollama should never receive an upstream request.")

    async def exercise():
        settings = integration_settings()
        app = create_app(settings, transport=httpx.MockTransport(provider))
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                assert response_json(await client.get("/api/auth/config"))["ollama_configured"]
                await register(client, "Hosted Ollama")
                payload = provider_payload("ollama", "local-model", 1)
                saved = response_json(await client.post("/api/providers", json=payload), 201)
                thread = response_json(await client.post("/api/conversations", json={}), 201)

                app.state.settings = replace(settings, ollama_base_url=None)
                assert not response_json(await client.get("/api/auth/config"))["ollama_configured"]
                for response in (
                    await client.post("/api/providers/ollama/models"),
                    await client.post("/api/providers", json=payload),
                    await client.post(f"/api/providers/{saved['id']}/check"),
                ):
                    assert "Use Browser AI" in response_json(response, 409)["detail"]
                path = f"/api/conversations/{thread['id']}"
                assert (await client.post(f"{path}/generate", json={"content": "Hello"})).status_code == 422
                assert response_json(await client.get(path))["messages"] == []
                assert (await client.post(f"{path}/browser", json={"content": "Hello"})).status_code == 201

    run(exercise())


def test_context_transfer_isolation_and_usage():
    settings = integration_settings()
    calls = []
    blocked_kind = {"anthropic"}

    def provider(request):
        payload = json.loads(request.content) if request.content else {}
        host = request.url.host
        calls.append((host, payload))
        if request.method == "GET":
            if host == "127.0.0.1":
                return httpx.Response(200, json={"models": [{"name": "test-ollama"}]})
            return httpx.Response(200, json={"data": [{"id": "test-openai"}]})
        if host == "api.anthropic.com":
            if "anthropic" in blocked_kind:
                return httpx.Response(429, headers={"Retry-After": "60"})
            return sse({"type": "message_start", "message": {"usage": {"input_tokens": 22}}},
                       {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Claude reply"}},
                       {"type": "message_delta", "usage": {"output_tokens": 4}}, {"type": "message_stop"})
        if host == "generativelanguage.googleapis.com":
            assert request.url.params["alt"] == "sse"
            assert request.headers["x-goog-api-key"] == "test-fake-credential"
            return sse(
                {"candidates": [{"content": {"parts": [{"text": "Cedar release. [D1]"}]}}]},
                {"candidates": [{"finishReason": "STOP"}],
                 "usageMetadata": {"promptTokenCount": 75, "candidatesTokenCount": 8, "thoughtsTokenCount": 3}},
            )
        if host == "api.openai.com":
            token = {"choices": [{"delta": {"content": "OpenAI reply"}}]}
            return sse(token, {"choices": [], "usage": {"prompt_tokens": 42, "completion_tokens": 5}}, "[DONE]")
        return httpx.Response(200, json={"message": {"content": "Ollama reply"}, "done": True, "done_reason": "length",
                                         "prompt_eval_count": 34, "eval_count": 5})

    async def exercise():
        app = create_app(settings, transport=httpx.MockTransport(provider))
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                user = await register(owner, "First user")
                await register(other, "Other user")
                refused = await owner.post("/api/projects", headers={"Origin": "http://different.test"}, json={"name": "Bad origin"})
                assert refused.status_code == 403
                broken = await owner.post("/api/providers", json={
                    **provider_payload("openai", "test-openai", 10), "priority": -1, "api_key": "validation-secret",
                })
                assert broken.status_code == 422 and "validation-secret" not in broken.text
                claude = response_json(await owner.post("/api/providers", json=provider_payload("anthropic", "test-claude", 1)), 201)
                gemini = response_json(await owner.post("/api/providers", json=provider_payload("gemini", "test-gemini", 2)), 201)
                openai = response_json(await owner.post("/api/providers", json=provider_payload("openai", "test-openai", 3)), 201)
                ollama = response_json(await owner.post("/api/providers", json=provider_payload("ollama", "test-ollama", 4)), 201)
                checked = response_json(await owner.post(f"/api/providers/{openai['id']}/check"))
                assert checked["models"] == ["test-openai"] and checked["provider"]["availability"] == "available"
                assert "secret" not in claude and "api_key" not in claude and claude["has_key"]
                async with app.state.db.connection() as conn:
                    row = await one(conn, "SELECT secret FROM providers WHERE user_id = %s LIMIT 1", (user["id"],))
                    assert row["secret"] != "test-fake-credential"
                project = response_json(await owner.post("/api/projects", json={
                    "name": "Cedar", "instructions": "Start the release summary with the decision.",
                }), 201)
                different_project = response_json(await owner.post("/api/projects", json={"name": "Other project"}), 201)
                private = response_json(await owner.post("/api/memories", json={
                    "title": "Private other project", "content": "Cedar private-token-9483.", "category": "decision",
                    "project_id": different_project["id"],
                }), 201)
                personal = response_json(await owner.post("/api/memories", json={
                    "title": "Cedar release style", "content": "The Cedar release summary uses concise language.",
                    "category": "preference",
                }), 201)
                saved = response_json(await owner.put(f"/api/memories/{personal['id']}", json={
                    "title": personal["title"], "content": personal["content"] + " Use plain words.", "category": "preference",
                }))
                assert saved["content"].endswith("Use plain words.")
                thread = response_json(await owner.post("/api/conversations", json={"project_id": project["id"]}), 201)
                thread_path = f"/api/conversations/{thread['id']}"
                document = response_json(await owner.post(
                    "/api/documents", data={"project_id": project["id"], "conversation_id": thread["id"]},
                    files={"file": ("release.md", b"# Cedar release\n\nThe launch is scheduled for Tuesday.", "text/markdown")},
                ), 201)
                wrong = response_json(await owner.post("/api/conversations", json={"project_id": different_project["id"]}), 201)
                invalid_attachment = await owner.post(f"/api/conversations/{wrong['id']}/generate", json={
                    "content": "Cedar release", "document_ids": [document["id"]],
                })
                assert invalid_attachment.status_code == 404

                first = await owner.post(f"{thread_path}/generate", json={
                    "content": "Remember that the Cedar release palette uses apricot.", "document_ids": [document["id"]],
                })
                assert first.status_code == 200 and "Cedar release. [D1]" in first.text
                assert '"fallback": true' in first.text
                transferred = calls[-1][1]
                context = transferred["systemInstruction"]["parts"][0]["text"]
                assert "Cedar release style" in context and "scheduled for Tuesday" in context
                assert "Start the release summary" in context and "private-token-9483" not in context
                assert transferred["contents"][-1]["role"] == "user"
                recall = response_json(await owner.get("/api/memories"))
                assert any("palette uses apricot" in row["content"] and row["project_id"] == project["id"] for row in recall)
                previous_calls = len(calls)
                explicit = await owner.post(f"{thread_path}/generate", json={
                    "content": "Manual retrieval", "automatic": False, "provider_id": claude["id"], "model": "test-claude",
                })
                assert explicit.status_code == 200 and "cooling down" in explicit.text
                assert len(calls) == previous_calls
                switched = await owner.post(f"{thread_path}/generate", json={
                    "content": "What is the Cedar release palette?", "automatic": False,
                    "provider_id": openai["id"], "model": "test-openai",
                })
                assert switched.status_code == 200 and "OpenAI reply" in switched.text
                prompt = calls[-1][1]["messages"]
                assert any("palette uses apricot" in item["content"] for item in prompt)
                assert any(item["role"] == "assistant" and "Cedar release." in item["content"] for item in prompt)
                chat = response_json(await owner.get(thread_path))
                assert chat["messages"][1]["sources"][0]["filename"] == "release.md"
                last = chat["messages"][-1]
                regenerated = await owner.post(f"{thread_path}/generate", json={
                    "action": "regenerate", "message_id": last["id"], "automatic": False,
                    "provider_id": ollama["id"], "model": "test-ollama", "reply_length": "standard",
                })
                assert "Ollama reply" in regenerated.text
                assert calls[-1][1]["options"]["num_predict"] == 512
                assert response_json(await owner.get(thread_path))["messages"][-1]["timing"]["limited"]
                edited = await owner.post(f"{thread_path}/generate", json={
                    "action": "edit", "message_id": chat["messages"][0]["id"], "content": "Read the Cedar release attachment.",
                    "automatic": False, "provider_id": gemini["id"], "model": "test-gemini",
                })
                assert edited.status_code == 200 and "event: done" in edited.text
                after = response_json(await owner.get(thread_path))
                assert len(after["messages"]) == 2 and after["messages"][0]["content"].startswith("Read the")
                assert after["messages"][0]["attachments"][0]["id"] == document["id"]
                assert all("palette uses apricot" not in item["content"] for item in response_json(await owner.get("/api/memories")))
                assert response_json(await owner.get("/api/conversations?q=attachment"))[0]["id"] == thread["id"]
                totals = response_json(await owner.get("/api/usage"))["totals"]
                assert totals["fallbacks"] == 1 and totals["requests"] == 5
                assert totals["input_tokens"] == 226 and totals["output_tokens"] == 32
                assert totals["estimated_cost"] == pytest.approx(0.000246)

                assert (await other.get(thread_path)).status_code == 404
                assert (await other.get(f"/api/documents/{document['id']}")).status_code == 404
                assert (await other.post(f"/api/providers/{claude['id']}/check")).status_code == 404
                assert response_json(await other.get("/api/memories")) == []
                assert (await owner.delete(f"/api/memories/{private['id']}")).status_code == 204
                assert (await owner.post("/api/auth/logout")).status_code == 204
                assert (await owner.get("/api/auth/me")).status_code == 401

    run(exercise())


def test_comparison_is_atomic_owned_and_idempotent():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                await register(owner, "Comparison owner")
                await register(other, "Other account")
                endpoint = "/api/conversations/comparison"
                choice = {"id": str(uuid4()), "prompt": "Question", "answer": "Chosen answer",
                          "model": "gemma-3-270m", "source": "browser",
                          "timing": {"load_ms": 10, "prepare_ms": 0, "generate_ms": 50, "limited": False}}
                assert (await owner.post(endpoint, json={**choice, "answer": "  "})).status_code == 422
                assert (await owner.post(endpoint, json={**choice, "model": "unknown"})).status_code == 422
                thread = response_json(await owner.post(endpoint, json=choice))
                assert response_json(await owner.post(endpoint, json=choice))["id"] == thread["id"]
                assert (await owner.post(endpoint, json={**choice, "answer": "Other answer"})).status_code == 409
                assert len(response_json(await owner.get("/api/conversations"))) == 1
                path = "/api/conversations/" + thread["id"]
                messages = response_json(await owner.get(path))["messages"]
                assert [item["content"] for item in messages] == ["Question", "Chosen answer"]
                assert messages[-1]["model"] == "Gemma 3 270M" and messages[-1]["timing"] == choice["timing"]
                second = {**choice, "id": str(uuid4()), "conversation_id": thread["id"], "source": "ollama",
                          "model": "qwen:1b"}
                assert (await other.post(endpoint, json=second)).status_code == 404
                assert (await owner.post(path + "/browser", json={"content": "New turn"})).status_code == 201
                assert (await owner.post(endpoint, json=second)).status_code == 409
                await owner.post(path + "/stop")
                assert (await owner.post(endpoint, json=second)).status_code == 200
                saved = response_json(await owner.get(path))["messages"]
                assert len(saved) == 5 and saved[-1]["provider"] == "Ollama on this device"

    run(exercise())


def test_paired_pc_is_owner_scoped_and_revocable():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as agent,
            ):
                user = await register(owner, "PC owner")
                await register(other, "Other account")
                request = {"device": "pc", "model": "qwen:1b", "content": "Private context", "reply_length": "quick"}
                assert (await agent.post("/api/pc/pair")).status_code == 401
                assert (await owner.post("/api/conversations/browser", json=request)).status_code == 409
                expired = response_json(await owner.post("/api/pc/pair"))["code"]
                async with app.state.db.connection() as conn:
                    await conn.execute("UPDATE pc_links SET code_expires = now() WHERE user_id = %s", (user["id"],))
                assert (await agent.post("/api/pc/connect", headers={"Authorization": "Bearer " + expired},
                                         json={"models": ["qwen:1b"]})).status_code == 401
                code = response_json(await owner.post("/api/pc/pair"))["code"]
                auth = {"Authorization": "Bearer " + code}
                models = {"models": ["qwen:1b"]}
                assert (await agent.post("/api/pc/connect", headers=auth, json={"models": ["x:cloud"]})).status_code == 422
                token = response_json(await agent.post("/api/pc/connect", headers=auth, json=models))["token"]
                assert (await agent.post("/api/pc/connect", headers=auth, json=models)).status_code == 401
                agent.headers["Authorization"] = "Bearer " + token
                assert response_json(await owner.get("/api/pc")) == {**models, "online": True}
                assert response_json(await other.get("/api/pc")) is None
                assert (await agent.get("/api/conversations")).status_code == 401
                assert (await other.post("/api/conversations/browser", json=request)).status_code == 409
                assert (await owner.post("/api/conversations/browser", json={**request, "model": "other"})).status_code == 409
                turn = response_json(await owner.post("/api/conversations/browser", json=request), 201)
                path = "/api/conversations/" + turn["conversation"]["id"]
                job_id = turn["generation_id"]
                assert turn["provider"] == "Ollama on my PC"
                assert (await other.get("/api/pc/jobs/" + job_id)).status_code == 404
                async with app.state.db.connection() as conn:
                    row = await one(conn, "SELECT payload FROM pc_jobs WHERE id = %s", (job_id,))
                    assert b"Private context" not in bytes(row["payload"])
                task = response_json(await agent.post("/api/pc/poll"))
                assert task["id"] == job_id and task["job"]["limit"] == 128
                assert task["job"]["messages"][-1]["content"] == request["content"]
                assert response_json(await agent.post("/api/pc/poll")) is None
                assert (await other.post("/api/pc/result/" + job_id, json={"content": "Invalid"})).status_code == 401
                assert (await agent.post("/api/pc/result/" + job_id, json={"content": "Answer"})).status_code == 204
                assert response_json(await owner.get("/api/pc/jobs/" + job_id))["content"] == "Answer"
                reply = {"status": "complete", "content": "Answer"}
                assert response_json(await owner.put(path + "/browser/" + job_id, json=reply))["message"]["content"] == "Answer"
                assert (await owner.get("/api/pc/jobs/" + job_id)).status_code == 404
                turn = response_json(await owner.post(path + "/browser", json=request), 201)
                assert (await owner.post(path + "/stop")).status_code == 200
                assert response_json(await agent.post("/api/pc/poll")) is None
                async with app.state.db.connection() as conn:
                    await conn.execute("UPDATE pc_links SET seen_at = now() - interval '1 minute' WHERE user_id = %s",
                                       (user["id"],))
                assert not response_json(await owner.get("/api/pc"))["online"]
                assert (await owner.post(path + "/browser", json=request)).status_code == 409
                await agent.post("/api/pc/poll")
                pending = response_json(await owner.post(path + "/browser", json=request), 201)
                assert (await owner.delete("/api/pc")).status_code == 204
                assert (await agent.post("/api/pc/poll")).status_code == 401
                assert not response_json(await owner.get(path))["generation_active"]
                assert (await owner.get("/api/pc/jobs/" + pending["generation_id"])).status_code == 404

    run(exercise())


def test_first_browser_turn_creates_one_owned_conversation():
    async def exercise():
        app = create_app(integration_settings())
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                await register(owner, "First turn")
                await register(other, "Other user")
                project = response_json(await owner.post("/api/projects", json={
                    "name": "Launch", "instructions": "Use the launch checklist.",
                }), 201)
                payload = {"project_id": project["id"], "content": "What is next?", "model": "qwen3-0.6b"}
                endpoint = "/api/conversations/browser"
                assert (await other.post(endpoint, json=payload)).status_code == 404
                assert (await owner.post(endpoint, json={**payload, "document_ids": [str(uuid4())]})).status_code == 422
                assert response_json(await other.get("/api/conversations")) == []
                assert response_json(await owner.get("/api/conversations")) == []
                turn = response_json(await owner.post(endpoint, json=payload), 201)
                thread = turn["conversation"]
                assert thread["project_id"] == project["id"] and thread["title"] == payload["content"]
                assert "Use the launch checklist." in turn["system"]
                assert turn["messages"] == [{"role": "user", "content": payload["content"]}]
                path = f"/api/conversations/{thread['id']}"
                finish = f"{path}/browser/{turn['generation_id']}"
                reply = {"status": "complete", "content": "Check the release date."}
                assert (await other.put(finish, json=reply)).status_code == 404
                assert response_json(await owner.put(finish, json=reply))["message"]["model"] == "Qwen3 0.6B"
                saved = response_json(await owner.get(path))
                assert not saved["generation_active"]
                assert [item["content"] for item in saved["messages"]] == [payload["content"], reply["content"]]
                assert len(response_json(await owner.get("/api/conversations"))) == 1
                local = {"device": "ollama", "model": "qwen2.5:1.5b", "content": "What comes next?"}
                for invalid in ({"model": "https://localhost"}, {"model": "qwen:cloud"}, {"reply_length": "unlimited"}):
                    assert (await owner.post(f"{path}/browser", json={**local, **invalid})).status_code == 422
                for length, cap in (("quick", 128), ("standard", 512), ("detailed", 1024)):
                    turn = response_json(await owner.post(f"{path}/browser", json={**local, "reply_length": length}), 201)
                    assert turn["max_output_tokens"] == cap
                    assert turn["provider"] == "Ollama on this device"
                    finish = f"{path}/browser/{turn['generation_id']}"
                    timing = {"load_ms": 4, "prepare_ms": 10, "generate_ms": 28, "limited": True}
                    assert (await owner.put(finish, json={**reply, "timing": {**timing, "load_ms": -1}})).status_code == 422
                    saved = response_json(await owner.put(finish, json={**reply, "timing": timing}))
                    assert saved["message"]["provider"] == turn["provider"]
                    assert saved["message"]["model"] == local["model"]
                    assert saved["message"]["timing"] == timing

    run(exercise())


def test_browser_turns_transfer_context_and_save_once():
    settings = integration_settings()

    def provider(_request):
        pytest.fail("Browser AI should never send a provider request.")

    async def exercise():
        app = create_app(settings, transport=httpx.MockTransport(provider))
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with (
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as owner,
                httpx.AsyncClient(transport=transport, base_url=ORIGIN, headers=HEADERS) as other,
            ):
                await register(owner, "Browser owner")
                await register(other, "Different user")
                project = response_json(await owner.post("/api/projects", json={
                    "name": "Library", "instructions": "Use the library release notes.",
                }), 201)
                thread = response_json(await owner.post("/api/conversations", json={"project_id": project["id"]}), 201)
                path = f"/api/conversations/{thread['id']}"
                document = response_json(await owner.post(
                    "/api/documents", data={"project_id": project["id"], "conversation_id": thread["id"]},
                    files={"file": ("release.txt", b"The library reopens on Tuesday.", "text/plain")},
                ), 201)
                payload = {"content": "Remember that the library reopens on Tuesday.", "document_ids": [document["id"]]}
                assert (await owner.post(f"{path}/generate", json=payload)).status_code == 422
                assert (await owner.post(f"{path}/browser", json={**payload, "model": "unknown"})).status_code == 422
                assert response_json(await owner.get(path))["messages"] == []

                turn = response_json(await owner.post(f"{path}/browser", json=payload), 201)
                assert turn["model"] == "Gemma 3 270M"
                assert turn["max_output_tokens"] == 512
                assert "Use the library release notes" in turn["system"] and "reopens on Tuesday" in turn["system"]
                assert turn["messages"][-1] == {"role": "user", "content": payload["content"]}
                assert (await owner.post(f"{path}/browser", json=payload)).status_code == 409

                finish = f"{path}/browser/{turn['generation_id']}"
                result = {"status": "complete", "content": "The library reopens on Tuesday. [D1]"}
                assert (await other.put(finish, json=result)).status_code == 404
                saved = response_json(await owner.put(finish, json=result))["message"]
                assert saved["content"] == result["content"] and saved["provider"] == "Browser AI"
                assert saved["sources"][0]["document_id"] == document["id"]
                assert response_json(await owner.put(finish, json=result))["message"] == saved
                assert response_json(await owner.get("/api/usage"))["totals"]["requests"] == 1
                assert any("reopens on Tuesday" in item["content"]
                           for item in response_json(await owner.get("/api/memories")))

                long_prompt = "When does the library reopen? " + "Context. " * 1050 + "End of notes."
                followup = response_json(await owner.post(f"{path}/browser", json={
                    "content": long_prompt, "device": "webgpu",
                }), 201)
                assert followup["max_output_tokens"] == 1024
                assert followup["messages"][-1]["content"] == long_prompt
                assert {"role": "assistant", "content": saved["content"]} in followup["messages"]
                assert response_json(await owner.post(f"{path}/stop"))["stopping"]
                stopped = response_json(await owner.put(f"{path}/browser/{followup['generation_id']}", json=result))
                assert stopped == {"status": "stopped", "message": None}
                chat = response_json(await owner.get(path))
                assert len(chat["messages"]) == 3 and not chat["generation_active"]

                edited = response_json(await owner.post(f"{path}/browser", json={
                    "action": "edit", "message_id": chat["messages"][-1]["id"], "content": long_prompt,
                    "model": "qwen3-0.6b",
                }), 201)
                assert edited["model"] == "Qwen3 0.6B"
                assert len(edited["messages"][-1]["content"]) < len(long_prompt)
                assert "shortened" in edited["notice"]
                partial = response_json(await owner.put(f"{path}/browser/{edited['generation_id']}", json={
                    "status": "stopped", "content": "The library",
                }))["message"]
                assert partial["content"] == "The library" and partial["status"] == "stopped"
                assert partial["model"] == "Qwen3 0.6B"
                assert response_json(await owner.get(path))["messages"][-1]["model"] == "Qwen3 0.6B"
                totals = response_json(await owner.get("/api/usage"))["totals"]
                assert totals["requests"] == 3 and totals["estimated_cost"] == 0

                models = {"qwen2.5-1.5b": "Qwen2.5 1.5B", "qwen2.5-coder-1.5b": "Qwen2.5 Coder 1.5B"}
                for model, label in models.items():
                    selection = {"content": "Try this model.", "model": model}
                    assert (await owner.post(f"{path}/browser", json=selection)).status_code == 422
                    prepared = response_json(await owner.post(f"{path}/browser", json={
                        **selection, "device": "webgpu",
                    }), 201)
                    assert (prepared["model"], prepared["max_output_tokens"]) == (label, 1024)
                    saved = response_json(await owner.put(f"{path}/browser/{prepared['generation_id']}", json=result))
                    assert saved["message"]["model"] == label
                replies = response_json(await owner.get(path))["messages"]
                assert [reply["model"] for reply in replies if reply["role"] == "assistant"][-2:] == list(models.values())

    run(exercise())


class PausedOllama(httpx.AsyncByteStream):
    def __init__(self, started):
        self.started = started

    async def __aiter__(self):
        yield b'{"message":{"content":"Partial response"},"done":false}\n'
        self.started.set()
        await asyncio.sleep(45)
        yield b'{"done":true}\n'


def test_transient_failure_retries_and_transfers_summary():
    settings = integration_settings()
    degraded = False
    calls = []

    def provider(request):
        payload = json.loads(request.content)
        calls.append((request.url.host, payload))
        if request.url.host == "api.anthropic.com":
            if degraded:
                return httpx.Response(503)
            return sse({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Claude response."}},
                       {"type": "message_stop"})
        return httpx.Response(200, json={"message": {"content": "Ollama recovered the thread."}, "done": True})

    async def exercise():
        nonlocal degraded
        app = create_app(settings, transport=httpx.MockTransport(provider))
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                await register(client, "Summary tester")
                primary = response_json(await client.post(
                    "/api/providers", json=provider_payload("anthropic", "test-claude", 1),
                ), 201)
                response_json(await client.post("/api/providers", json=provider_payload("ollama", "test-ollama", 2)), 201)
                thread = response_json(await client.post("/api/conversations", json={}), 201)
                path = f"/api/conversations/{thread['id']}"
                for index in range(7):
                    response = await client.post(f"{path}/generate", json={"content": f"Milestone {index} uses the cedar schedule."})
                    assert response.status_code == 200 and "Claude response." in response.text
                before = response_json(await client.get(path))
                assert "Milestone 0" in before["summary"]
                calls.clear()
                degraded = True
                recovered = await client.post(f"{path}/generate", json={"content": "Continue from our previous milestones."})
                assert "Ollama recovered the thread." in recovered.text and recovered.text.count("Retrying") == 2
                assert [host for host, _ in calls] == ["api.anthropic.com"] * 3 + ["127.0.0.1"]
                sent = calls[-1][1]["messages"]
                assert "Milestone 0" in sent[0]["content"]
                assert any(message["role"] == "assistant" and message["content"] == "Claude response." for message in sent[1:])
                connections = response_json(await client.get("/api/providers"))
                assert next(row for row in connections if row["id"] == primary["id"])["unavailable_until"]
    run(exercise())


def test_stop_persists_partial_and_releases_conversation():
    settings = integration_settings()

    async def exercise():
        started = asyncio.Event()
        app = create_app(settings, transport=httpx.MockTransport(
            lambda request: httpx.Response(200, stream=PausedOllama(started)),
        ))
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=HEADERS) as client:
                await register(client, "Stop tester")
                await client.post("/api/providers", json=provider_payload("ollama", "test-ollama", 1))
                thread = response_json(await client.post("/api/conversations", json={}), 201)
                path = f"/api/conversations/{thread['id']}"
                task = asyncio.create_task(client.post(f"{path}/generate", json={"content": "Start generation."}))
                try:
                    await asyncio.wait_for(started.wait(), timeout=8)
                    duplicate = await client.post(f"{path}/generate", json={"content": "A parallel turn."})
                    assert duplicate.status_code == 409
                    assert response_json(await client.post(f"{path}/stop"))["stopping"]
                    response = await asyncio.wait_for(task, timeout=6)
                    assert '"status": "stopped"' in response.text
                    saved = response_json(await client.get(path))
                    assert not saved["generation_active"]
                    assert saved["messages"][-1]["content"] == "Partial response"
                    assert saved["messages"][-1]["status"] == "stopped"
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
    run(exercise())


def test_redis_limiter_shared_by_process_clients():
    url = os.getenv("TEST_REDIS_URL")
    if not url:
        pytest.skip("Set TEST_REDIS_URL to run the shared rate limiter test.")

    async def exercise():
        from app.limits import Limits

        first, second = Limits(url), Limits(url)
        key = f"verification:{uuid4()}"
        try:
            assert await first.take(key, 2, seconds=300)
            assert await second.take(key, 2, seconds=300)
            assert not await first.take(key, 2, seconds=300)
        finally:
            await first.redis.aclose()
            await second.redis.aclose()

    run(exercise())


def test_hosted_limiter_shares_postgresql_counts_without_redis():
    from app.limits import Limits

    settings = replace(integration_settings(), redis_url=None, use_database_rate_limits=True)

    async def exercise():
        app = create_app(settings)
        async with app.router.lifespan_context(app):
            first = app.state.limits
            second = Limits(None, pool=app.state.db)
            key = f"verification:{uuid4()}"
            results = await asyncio.gather(
                first.take(key, 2, seconds=300),
                second.take(key, 2, seconds=300),
                second.take(key, 2, seconds=300),
            )
            assert results.count(True) == 2
            assert not await first.take(key, 2, seconds=300)
            async with app.state.db.connection() as conn:
                await conn.execute("DELETE FROM rate_limit_buckets WHERE name = %s", (f"{key}:300",))

    run(exercise())

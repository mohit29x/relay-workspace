import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { browserModels, defaultBrowserModel, isBrowserModelId } from "../lib/browser-models";

async function register(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email", { exact: true }).fill(`relay-${crypto.randomUUID()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("a-strong-test-password");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: `How can I help, ${name}?` })).toBeVisible();
}

async function seedThread(page: Page, title: string, messages: { role: string; content: string }[], source?: string,
                          projectId?: string) {
  const response = await page.request.post("/api/context/import", {
    headers: { "X-Workspace-Request": "1" },
    data: { archive: { format: "relay-context", version: 1, title, messages }, source, project_id: projectId },
  });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  await page.goto(`/?chat=${id}`);
  return id as string;
}

test("keeps a pending sign-in error on the sign-in form", async ({ page }) => {
  let release = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/auth/login", async (route) => {
    await pending;
    await route.fulfill({ status: 401, json: { detail: "Email or password is incorrect." } });
  });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("login@example.test");
  await page.getByLabel("Password", { exact: true }).fill("example-password");
  const switchForm = page.getByRole("button", { name: "Create an account" });
  try {
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(switchForm).toBeDisabled();
  } finally {
    release();
  }
  const error = page.getByText("Email or password is incorrect.");
  await expect(error).toBeVisible();
  await expect(switchForm).toBeEnabled();
  await switchForm.click();
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await expect(error).toHaveCount(0);
});

test("branches from a message and opens the intact original", async ({ page }) => {
  await register(page, "Branch");
  const parent = await seedThread(page, "Planning", [
    { role: "user", content: "Original prompt" },
    { role: "assistant", content: "First answer" },
    { role: "user", content: "Later question" },
  ]);
  const answer = page.getByRole("article", { name: "Assistant response" });
  await answer.getByRole("button", { name: "Branch from here" }).click();
  await expect(page).not.toHaveURL(new RegExp(parent));
  await expect(answer).toContainText("First answer");
  await expect(page.getByText("Later question", { exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Open original chat" }).click();
  await expect(page).toHaveURL(new RegExp(parent));
  await expect(page.getByText("Later question", { exact: true })).toBeVisible();
});

test("preloads Browser AI and shares the same load with Send", async ({ page }) => {
  await page.addInitScript(() => {
    class ModelWorker extends EventTarget {
      private ready = () => this.emit({ type: "ready" });
      constructor() {
        super();
        window.addEventListener("relay-test-model-ready", this.ready);
      }
      private emit(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
      postMessage(message: { type: "load"; model: string } |
        { type: "generate"; maxOutputTokens: number; prompts: { role: string; content: string }[] }) {
        if (message.type === "load") {
          document.documentElement.dataset.modelLoads = String(Number(document.documentElement.dataset.modelLoads || 0) + 1);
          document.documentElement.dataset.loadedModel = message.model;
          this.emit({ type: "device", device: message.model.startsWith("qwen2.5") ? "webgpu" : "wasm" });
          this.emit({ type: "progress", percent: 25 });
        } else {
          document.documentElement.dataset.limit = String(message.maxOutputTokens);
          document.documentElement.dataset.previousReply = message.prompts.at(-2)?.content;
          this.emit({ type: "delta", text: "Preloaded reply." });
          if (message.prompts.at(-1)?.content.startsWith("Write the next part")) {
            this.emit({ type: "delta", text: " A new point." });
          }
          this.emit({ type: "done", reachedLimit: message.maxOutputTokens === 128 });
        }
      }
      terminate() { window.removeEventListener("relay-test-model-ready", this.ready); }
    }
    Object.defineProperty(window, "Worker", { value: ModelWorker });
  });
  await register(page, "Preload");
  const starts: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.startsWith("/api/conversations")) starts.push(path);
  });
  await page.getByRole("button", { name: "Use Browser AI" }).click();
  const picker = page.getByLabel("Model and provider selection");
  await expect(picker).toContainText("Loading");
  await expect(page.locator("html")).toHaveAttribute("data-model-loads", "1");
  await page.getByRole("textbox", { name: "Message Relay" }).fill("Hello");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("article", { name: "Your message" })).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("relay-test-model-ready")));
  await expect(picker).toContainText("Ready");
  await expect(page.getByRole("article", { name: "Assistant response" })).toContainText("Preloaded reply.");
  expect(starts).toEqual(["/api/conversations/browser"]);
  await expect(page).toHaveURL(/\?chat=/);
  await expect(page.locator("html")).toHaveAttribute("data-model-loads", "1");
  await expect(page.locator("html")).toHaveAttribute("data-limit", "128");
  await expect(page.getByText(/Reply limit reached/)).toBeVisible();
  const continueReply = page.getByRole("button", { name: "Continue", exact: true });
  await expect(continueReply).toBeEnabled();
  await continueReply.click();
  await expect(page.getByRole("article", { name: "Assistant response" })).toHaveCount(2);
  await expect(page.locator("html")).toHaveAttribute("data-previous-reply", "Preloaded reply.");
  await expect(page.locator(".markdown-content").last()).toHaveText("A new point.");
  await expect(page.getByLabel("Reply timing").last()).toContainText("Limit reached");
  await expect(page.getByRole("article", { name: "Your message" }).last()).toContainText("Continue from where");
  await expect(continueReply).toBeEnabled();
  await picker.click();
  const length = page.getByRole("combobox", { name: "Reply length" });
  await expect(length).toHaveValue("quick");
  await length.selectOption("standard");
  const source = page.getByRole("combobox", { name: "Model source" });
  await source.selectOption("qwen3-0.6b");
  await expect(picker).toContainText("Qwen3 0.6B · Loading");
  await expect(page.locator("html")).toHaveAttribute("data-loaded-model", "qwen3-0.6b");
  await page.getByRole("textbox", { name: "Message Relay" }).fill("Try the second model.");
  await page.getByRole("button", { name: "Send message" }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("relay-test-model-ready")));
  const response = page.getByRole("article", { name: "Assistant response" }).last();
  await expect(response).toContainText("Qwen3 0.6B");
  await expect(page.locator("html")).toHaveAttribute("data-limit", "512");
  await expect(page.getByText(/Reply limit reached/)).toHaveCount(0);
  await expect(response).toContainText("Preloaded reply.");
  await expect(page.getByRole("button", { name: "Regenerate response" })).toBeVisible();
  await length.selectOption("detailed");
  for (const [id, label] of [["qwen2.5-1.5b", "Qwen2.5 1.5B"], ["qwen2.5-coder-1.5b", "Qwen2.5 Coder 1.5B"]]) {
    if (!(await source.isVisible())) await picker.click();
    await expect(source.getByRole("option", { name: `${label} (WebGPU)` })).toHaveAttribute("value", id);
    await source.selectOption(id);
    await expect(page.locator("html")).toHaveAttribute("data-loaded-model", id);
    await page.getByRole("textbox", { name: "Message Relay" }).fill(`Try ${label}.`);
    await page.getByRole("button", { name: "Send message" }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("relay-test-model-ready")));
    await expect(response).toContainText(label);
    await expect(page.locator("html")).toHaveAttribute("data-limit", "1024");
    await expect(response).toContainText("Preloaded reply.");
    await expect(page.getByRole("button", { name: "Stop generation" })).toHaveCount(0);
  }
  await page.reload();
  await expect(response).toContainText("Qwen2.5 Coder 1.5B");
  await expect(picker).toContainText("Qwen2.5 Coder 1.5B");
  await expect(page.getByLabel("Reply timing")).toHaveCount(5);
});

test("hands off to a saved website and imports into the originating chat", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-write"]);
  await context.route("https://handoff.example.test/**", (route) => route.fulfill({ body: "<h1>Handoff target</h1>" }));
  await register(page, "Handoff");
  const bookmark = await page.request.post("/api/ai-websites", {
    headers: { "X-Workspace-Request": "1" }, data: { name: "Review site", url: "https://handoff.example.test/" },
  });
  expect(bookmark.status()).toBe(201);
  const id = await seedThread(page, "Handoff chat", [{ role: "user", content: "Review this change" }]);
  await page.getByLabel("Conversation options").click();
  await page.getByRole("button", { name: "Continue on a website" }).click();
  const handoff = page.getByRole("dialog", { name: "Continue on a website" });
  await expect(handoff.getByLabel("AI website")).toHaveValue("https://handoff.example.test/");
  await handoff.getByRole("button", { name: "Preview context" }).click();
  await expect(handoff.getByLabel("Context preview")).toHaveValue(/Review this change/);
  await handoff.getByRole("button", { name: "Copy context" }).click();
  await expect(handoff.getByText("Context copied.")).toBeVisible();
  const link = handoff.getByRole("link", { name: "Open Review site" });
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const opened = context.waitForEvent("page");
  await link.click();
  const popup = await opened;
  await expect(popup.getByRole("heading", { name: "Handoff target" })).toBeVisible();
  await popup.close();
  await handoff.getByRole("button", { name: "Import reply" }).click();
  const importer = page.getByRole("dialog", { name: "Import context" });
  await expect(importer.getByLabel("Import into")).toHaveValue(id);
  await expect(importer.getByLabel("Website name")).toHaveValue("Review site");
  await importer.getByLabel("Website reply").fill("Review completed.");
  await importer.getByRole("button", { name: "Import context" }).click();
  await expect(page).toHaveURL(new RegExp(id));
  await expect(page.getByRole("article", { name: "Assistant response" })).toContainText("Review completed.");
});

test("keeps the selected handoff website when bookmarks finish loading", async ({ page }) => {
  await register(page, "Handoff");
  await seedThread(page, "Handoff preferences", [{ role: "user", content: "Review notes" }]);
  let resolveBookmarks = () => {};
  const waitForSelection = new Promise<void>((resolve) => { resolveBookmarks = resolve; });
  await page.route("**/api/ai-websites", async (route) => {
    await waitForSelection;
    await route.fulfill({ json: [{ id: "bookmark", name: "Saved site", url: "https://saved.example.test/" }] });
  });
  try {
    await page.getByLabel("Conversation options").click();
    await page.getByRole("button", { name: "Continue on a website" }).click();
    const website = page.getByRole("combobox", { name: "AI website" });
    await website.selectOption("https://claude.ai/new");
    resolveBookmarks();
    await expect(website.getByRole("option", { name: /Saved site/ })).toBeAttached();
    await expect(website).toHaveValue("https://claude.ai/new");
  } finally {
    resolveBookmarks();
  }
});

test("filters history by project, model, website and date with a matching snippet", async ({ page }) => {
  await register(page, "Search");
  const response = await page.request.post("/api/projects", {
    headers: { "X-Workspace-Request": "1" }, data: { name: "Launch project" },
  });
  expect(response.status()).toBe(201);
  const project = await response.json();
  const id = await seedThread(page, "Launch notes", [
    { role: "user", content: "The release keyword is mountain." },
    { role: "assistant", content: "Ready to review." },
  ], "Review site", project.id);
  const request = { "X-Workspace-Request": "1" };
  const turn = await page.request.post(`/api/conversations/${id}/browser`, { headers: request, data: { content: "Next action?" } });
  expect(turn.status()).toBe(201);
  const generation = await turn.json();
  const done = await page.request.put(`/api/conversations/${id}/browser/${generation.generation_id}`, {
    headers: request, data: { status: "complete", content: "Proceed with review." },
  });
  expect(done.status()).toBe(200);
  await page.getByRole("button", { name: /Search Ctrl/ }).click();
  const dialog = page.getByRole("dialog", { name: "Search conversations" });
  await dialog.getByRole("textbox", { name: "Search conversations" }).fill("mountain");
  await dialog.getByRole("combobox", { name: "Project", exact: true }).selectOption(project.id);
  await dialog.getByLabel("Model").fill("Gemma");
  await dialog.getByLabel("Website").fill("Review site");
  const results = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.get("updated_from") === "2001-01-01");
  await dialog.getByLabel("Updated from").fill("2001-01-01");
  const filtered = await results;
  expect(filtered.status()).toBe(200);
  expect(new URL(filtered.url()).searchParams.get("timezone")).toBe(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
  await expect(dialog.getByRole("button", { name: /Launch notes/ })).toContainText("The release keyword is mountain.");
  await dialog.getByLabel("Updated through").fill("2001-01-02");
  await expect(dialog.getByText("No conversations found.")).toBeVisible();
  await dialog.getByLabel("Updated through").fill("");
  await dialog.getByLabel("Website").fill("Different website");
  await expect(dialog.getByText("No conversations found.")).toBeVisible();
});

test("creates, fills, edits and deletes a reusable prompt template", async ({ page }) => {
  await register(page, "Templates");
  const draft = page.getByRole("textbox", { name: "Message Relay" });
  await draft.fill("Existing draft");
  const open = page.getByRole("button", { name: "Prompt templates" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Prompt templates" });
  await dialog.getByRole("button", { name: "New template" }).click();
  await dialog.getByLabel("Template title").fill("Code review");
  await dialog.getByLabel("Template text").fill("Review {goal}. Prioritize {goal}.");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await dialog.getByLabel("goal", { exact: true }).fill("readability");
  await dialog.getByRole("button", { name: "Insert into draft" }).click();
  await expect(draft).toHaveValue("Existing draft\n\nReview readability. Prioritize readability.");
  await page.reload();
  await open.click();
  await dialog.getByRole("button", { name: "Edit template" }).click();
  await dialog.getByLabel("Template title").fill("Revised review");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await expect(dialog.getByRole("option", { name: "Revised review" })).toBeAttached();
  await dialog.getByRole("button", { name: "Delete template" }).click();
  await dialog.getByRole("button", { name: "Delete template" }).click();
  await expect(dialog.getByText("Save a prompt to reuse it in any chat.")).toBeVisible();
});

test("creates a project, saves and edits memory, previews knowledge, and switches theme", async ({ page }) => {
  await register(page, "Taylor");
  const nav = page.getByRole("complementary", { name: "Workspace navigation" });
  await nav.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByLabel("Project name").fill("Release notes");
  await page.getByLabel("Description", { exact: true }).fill("Notes for the next delivery.");
  await page.getByLabel("Instructions", { exact: true }).fill("Use concise prose.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Release notes", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New project chat" }).click();
  await expect(page.getByRole("heading", { name: "What’s next for Release notes?" })).toBeVisible();

  await nav.getByRole("button", { name: "Memories", exact: true }).click();
  await page.getByRole("button", { name: "Add memory" }).first().click();
  await page.getByLabel("Title", { exact: true }).fill("Writing style");
  await page.getByRole("textbox", { name: "Memory", exact: true }).fill("Write release notes in plain language.");
  await page.getByLabel("Scope", { exact: true }).selectOption({ label: "Release notes" });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Writing style" })).toBeVisible({ timeout: 45_000 });
  await page.getByRole("button", { name: "Edit Writing style" }).click();
  await page.getByRole("textbox", { name: "Memory", exact: true }).fill("Use concise sentences and concrete examples.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Use concise sentences and concrete examples.")).toBeVisible();

  await nav.getByRole("button", { name: "Knowledge base", exact: true }).click();
  await page.getByRole("button", { name: "Upload document" }).first().click();
  await page.getByLabel("File", { exact: true }).setInputFiles({
    name: "release.md", mimeType: "text/markdown", buffer: Buffer.from("# Release notes\nTuesday is the release date."),
  });
  await page.getByLabel("Scope", { exact: true }).selectOption({ label: "Release notes" });
  await page.getByRole("button", { name: "Upload and index" }).click();
  await page.getByRole("button", { name: /^release\.md\b/ }).click();
  await expect(page.getByText("Tuesday is the release date.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();

  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Theme").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(nav.getByRole("button", { name: "New chat", exact: true })).toBeVisible();
  await nav.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message Relay" })).toBeVisible();
});

test("offers local Ollama when the Relay server has no Ollama connection", async ({ page }) => {
  await page.route("**/api/auth/config", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), ollama_configured: false } });
  });
  await register(page, "Hosted");
  await page.getByRole("button", { name: "AI providers", exact: true }).click();
  await expect(page.getByText(/select Connect local Ollama/)).toBeVisible();
  await page.getByRole("button", { name: "Connect provider" }).first().click();
  await expect(page.getByRole("combobox", { name: "Provider" }).getByRole("option", { name: "Ollama" })).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: /Local models only/ }).check();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.getByRole("button", { name: "AI providers", exact: true }).click();
  await expect(page.getByRole("button", { name: "Connect provider" })).toHaveCount(0);
  await page.getByRole("button", { name: "Open chat" }).click();
  await expect(page.getByRole("button", { name: "Use Browser AI" })).toBeVisible();
  await page.route("http://127.0.0.1:11434/api/tags", (route) => route.abort());
  await page.getByLabel("Model and provider selection").click();
  await page.getByRole("button", { name: "Connect local Ollama" }).click();
  await expect(page.getByText(/allow local network access/)).toBeVisible();
  await expect(page.getByLabel("Local model")).toHaveCount(0);
  await expect(page.getByText(/couldn’t reach Ollama on this device/)).toBeVisible();
  await page.route("http://127.0.0.1:11434/api/tags", (route) => route.fulfill({ json: { models: [] } }));
  await page.getByRole("button", { name: "Connect local Ollama" }).click();
  await expect(page.getByText(/no installed local models/)).toBeVisible();
  await expect(page.locator('optgroup[label="In this browser"]')).toHaveCount(1);
  await page.evaluate(() => {
    class WorkerStub extends EventTarget {
      postMessage() { this.dispatchEvent(new MessageEvent("message", { data: { type: "ready" } })); }
      terminate() {}
    }
    Object.defineProperty(window, "Worker", { value: WorkerStub });
  });
  await page.getByRole("button", { name: "Use Browser AI instead" }).click();
  await expect(page.getByLabel("Model source")).toHaveValue(defaultBrowserModel);
});

test("connects to loopback only on request, compares models and saves a local reply", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const calls: { model: string; options: { num_predict: number }; messages: { content: string }[] }[] = [];
  let checks = 0;
  await page.route("http://127.0.0.1:11434/api/tags", async (route) => {
    checks++;
    await route.fulfill({ json: { models: [{ name: "alpha" }, { name: "beta" }, { name: "cloud:cloud" }] } });
  });
  await page.route("http://127.0.0.1:11434/api/chat", async (route) => {
    const request = route.request().postDataJSON();
    calls.push(request);
    await route.fulfill({ contentType: "application/x-ndjson", body:
      JSON.stringify({ message: { content: request.model + " answer" } }) + "\n" +
      JSON.stringify({ done: true, done_reason: "length", load_duration: 50000000 }) });
  });
  await register(page, "Local");
  const picker = page.getByLabel("Model and provider selection");
  await picker.click();
  expect(checks).toBe(0);
  await page.getByRole("button", { name: "Connect local Ollama" }).click();
  const source = page.getByLabel("Local model");
  await expect(source).toHaveValue("alpha");
  await expect(source.locator("option")).toHaveCount(2);
  await expect(page.getByLabel("Reply length")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Send message" })).toBeInViewport({ ratio: 1 });
  await source.selectOption("beta");
  await page.setViewportSize({ width: 1410, height: 900 });
  await page.getByRole("button", { name: "Compare models" }).click();
  const dialog = page.getByRole("dialog", { name: "Compare models" });
  await dialog.getByLabel("Prompt").fill("Compare this");
  await dialog.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(dialog.getByRole("article", { name: "alpha" })).toContainText("alpha answer");
  await expect(dialog.getByRole("article", { name: "beta" })).toContainText("beta answer");
  expect(calls.map((call) => call.messages)).toEqual(Array(2).fill([{ role: "user", content: "Compare this" }]));
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await expect(page).not.toHaveURL(/\?chat=/);
  await page.getByLabel("Reply length").selectOption("standard");
  await page.getByLabel("Message Relay").fill("Local question");
  await page.getByRole("button", { name: "Send message" }).click();
  const reply = page.getByRole("article", { name: "Assistant response" });
  await expect(reply).toContainText("beta answer");
  await expect(reply).toContainText("Load 0.05 s");
  expect(calls[2].options.num_predict).toBe(512);
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await picker.click();
  await page.getByRole("button", { name: "Compare models" }).click();
  await dialog.getByLabel("Prompt").fill("Choose one");
  await dialog.getByRole("button", { name: "Compare", exact: true }).click();
  await dialog.getByRole("article", { name: "alpha" }).getByRole("button", { name: "Use this answer" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Your message" }).last()).toHaveText(/Choose one/);
  await expect(reply).toHaveCount(2);
  await expect(reply.last()).toContainText("alpha answer");
  await expect(reply.last()).not.toContainText("beta answer");
  await expect(picker).toContainText("alpha");
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await page.reload();
  await expect(reply.last()).toContainText("alpha answer");
  await expect(reply.last()).toContainText("Limit reached");
  await expect(page.getByLabel("Reply timing")).toHaveCount(2);
  expect(checks).toBe(1);
  await page.getByLabel("Model and provider selection").click();
  await page.getByRole("button", { name: "Connect local Ollama" }).click();
  await expect(source).toHaveValue("alpha");
  await page.getByRole("button", { name: "Disconnect local Ollama" }).click();
  await expect(source).toHaveCount(0);
});

test("pairs a PC, uses it from another browser and revokes its access", async ({ page, browser }) => {
  await register(page, "PC");
  const picker = page.getByLabel("Model and provider selection");
  await picker.click();
  await page.getByRole("button", { name: "Pair my PC" }).click();
  const code = await page.getByLabel("Pairing code").inputValue();
  const headers = { "X-Workspace-Request": "1", Authorization: `Bearer ${code}` };
  const pairing = await page.request.post("/api/pc/connect", { headers, data: { models: ["qwen:1b"] } });
  expect(pairing.status()).toBe(200);
  headers.Authorization = `Bearer ${(await pairing.json()).token}`;
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("PC online")).toBeVisible();
  const phone = await browser.newContext({ storageState: await page.context().storageState(), viewport: { width: 360, height: 700 } });
  try {
    const remote = await phone.newPage();
    await remote.goto(page.url());
    await remote.getByLabel("Model and provider selection").click();
    await remote.getByLabel("Model source").selectOption("pc");
    await expect(remote.getByLabel("PC model")).toHaveValue("qwen:1b");
    await remote.getByLabel("Model and provider selection").click();
    await remote.getByLabel("Message Relay").fill("Hello from another device");
    const started = remote.waitForResponse((response) => response.url().endsWith("/browser"));
    await remote.getByRole("button", { name: "Send message" }).click();
    const turn = await (await started).json();
    const work = await (await page.request.post("/api/pc/poll", { headers })).json();
    expect(work.id).toBe(turn.generation_id);
    expect(work.job.model).toBe("qwen:1b");
    const result = await page.request.post(`/api/pc/result/${work.id}`, { headers, data: { content: "Hello from the PC" } });
    expect(result.status()).toBe(204);
    const reply = remote.getByRole("article", { name: "Assistant response" });
    await expect(reply).toContainText("Hello from the PC");
    await remote.reload();
    await expect(reply).toContainText("Hello from the PC");
    await page.getByRole("button", { name: "Unpair PC" }).click();
    await expect(page.getByRole("button", { name: "Pair my PC" })).toBeVisible();
    expect((await page.request.post("/api/pc/poll", { headers })).status()).toBe(401);
  } finally {
    await phone.close();
  }
});

test("streams an Ollama response and keeps the conversation after reload", async ({ page }) => {
  const models = (process.env.TEST_OLLAMA_MODELS || process.env.TEST_OLLAMA_MODEL || "").split(",").filter(Boolean);
  test.skip(!models.length, "Set TEST_OLLAMA_MODEL or TEST_OLLAMA_MODELS to installed Ollama models.");
  await register(page, "Avery");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: /Local models only/ }).check();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.getByRole("button", { name: "AI providers", exact: true }).click();
  await page.getByRole("button", { name: "Connect provider" }).first().click();
  await expect(page.getByLabel("Provider", { exact: true })).toHaveValue("ollama");
  await page.getByRole("button", { name: "Add installed Ollama models" }).click();
  await expect.poll(() => page.getByLabel("Model ID", { exact: true }).evaluateAll((inputs) =>
    inputs.map((input) => (input as HTMLInputElement).value))).toEqual(expect.arrayContaining(models));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Check connection" }).click();
  await expect(page.getByText(/Connection verified/)).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const picker = page.getByLabel("Model and provider selection");
  const replies = page.getByRole("article", { name: "Assistant response" });
  for (const [index, model] of models.entries()) {
    await picker.click();
    await page.getByRole("checkbox", { name: "Automatic routing" }).uncheck();
    await page.getByRole("combobox", { name: "Model", exact: true }).selectOption(model);
    await picker.click();
    await page.getByRole("textbox", { name: "Message Relay" }).fill("Say hello in one short sentence.");
    await page.getByRole("button", { name: "Send message" }).click();
    const reply = replies.nth(index);
    await expect(reply.getByText(model, { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: "Stop generation" })).toHaveCount(0, { timeout: 60_000 });
    await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  }
  await page.reload();
  await expect(replies).toHaveCount(models.length);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search conversations" });
  await search.getByRole("textbox", { name: "Search conversations" }).fill("one short sentence");
  await search.getByRole("button", { name: /Say hello/ }).click();
  await expect(search).not.toBeVisible();
  await page.getByRole("button", { name: "Usage dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Usage by model" })).toBeVisible();
  for (const model of models) {
    await expect(page.getByRole("cell").filter({ has: page.getByText(model, { exact: true }) }).first()).toBeVisible();
  }
});

test("opens saved websites and transfers context without a connected provider", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.route("https://assistant.example.test/**", (route) => route.fulfill({ body: "<h1>Example AI</h1>" }));
  await register(page, "Sam");
  await page.getByRole("button", { name: "AI websites", exact: true }).click();
  await page.getByRole("button", { name: "Add website" }).click();
  await page.getByLabel("Website name", { exact: true }).fill("Example AI");
  await page.getByLabel("Website URL").fill("https://assistant.example.test/");
  await page.getByRole("button", { name: "Save website" }).click();
  const launch = page.getByRole("link", { name: "Open Example AI" });
  await expect(launch).toHaveAttribute("rel", "noopener noreferrer");
  const opened = context.waitForEvent("page");
  await launch.click();
  const popup = await opened;
  await expect(popup.getByRole("heading", { name: "Example AI" })).toBeVisible();
  await popup.close();

  await page.getByRole("button", { name: "Import context" }).click();
  const importer = page.getByRole("dialog", { name: "Import context" });
  await importer.getByLabel("Conversation title").fill("Release review");
  await importer.getByLabel("Website name").fill("Example AI");
  await importer.getByLabel("Your prompt").fill("Summarize the release.");
  await importer.getByLabel("Website reply").fill("The release is ready for review.");
  await importer.getByRole("button", { name: "Import context" }).click();
  await expect(page.getByRole("article", { name: "Assistant response" })).toContainText("The release is ready for review.");
  const options = page.getByLabel("Conversation options");
  await options.click();
  await page.getByRole("button", { name: "Export context" }).click();
  const exporter = page.getByRole("dialog", { name: "Export context" });
  await exporter.getByRole("button", { name: "Preview context" }).click();
  await expect(exporter.getByLabel("Context preview")).toHaveValue(/Summarize the release\.[\s\S]*The release is ready for review\./);
  await exporter.getByRole("button", { name: "Copy context" }).click();
  await expect(exporter.getByRole("status")).toHaveText("Context copied.");
  const download = page.waitForEvent("download");
  await exporter.getByRole("button", { name: "Download JSON" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("relay-context.json");
  const contents = await readFile(await file.path());
  await exporter.getByRole("button", { name: "Close dialog" }).click();

  await options.click();
  await page.getByRole("button", { name: "Import into chat" }).click();
  await importer.getByLabel("Website reply").fill("The follow-up is saved in the same chat.");
  await importer.getByRole("button", { name: "Import context" }).click();
  await expect(page.getByRole("article", { name: "Assistant response" }).last()).toContainText("The follow-up");
  await page.reload();
  await expect(page.getByRole("article", { name: "Assistant response" })).toHaveCount(2);

  await page.getByRole("button", { name: "AI websites", exact: true }).click();
  await expect(launch).toBeVisible();
  await page.getByRole("button", { name: "Import context" }).click();
  await importer.getByLabel("Import format").selectOption("archive");
  await importer.getByLabel("Relay archive file").setInputFiles({
    name: "relay-context.json", mimeType: "application/json", buffer: contents,
  });
  await expect(importer.getByLabel("Relay context JSON")).toHaveValue(/relay-context/);
  await importer.getByRole("button", { name: "Import context" }).click();
  await expect(page.getByRole("article", { name: "Assistant response" })).toHaveCount(1);
  await expect(page.getByRole("article", { name: "Assistant response" })).toContainText("The release is ready for review.");
});

test("runs a browser model without a configured provider", async ({ page }) => {
  test.skip(process.env.TEST_BROWSER_AI !== "1", "Set TEST_BROWSER_AI=1 to download and run the browser model.");
  const selection = process.env.TEST_BROWSER_AI_MODEL ?? null;
  const id = isBrowserModelId(selection) ? selection : defaultBrowserModel;
  const model = browserModels[id];
  const loadTimeout = model.gpuOnly ? 3_615_000 : 615_000;
  test.setTimeout(loadTimeout + 300_000);
  const expectedDevice = model.gpuOnly ? "webgpu" : process.env.TEST_BROWSER_AI_DEVICE;
  if (expectedDevice === "wasm") {
    await page.route("**/ort-wasm-simd-threaded.asyncify.*", (route) => route.abort());
  }
  await register(page, "Jordan");
  const picker = page.getByLabel("Model and provider selection");
  await picker.click();
  await page.getByRole("combobox", { name: "Model source" }).selectOption(id);
  await picker.click();
  const coder = id === "qwen2.5-coder-1.5b";
  await page.getByRole("textbox", { name: "Message Relay" }).fill(coder
    ? "Return only a one-line JavaScript expression that adds 2 and 3." : "Reply with just the word hello.");
  const error = page.locator(".form-error");
  const browserTurn = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/browser"), { timeout: loadTimeout });
  await page.getByRole("button", { name: "Send message" }).click();
  const prepared = await Promise.race([browserTurn, error.waitFor({ timeout: loadTimeout }).then(async () => {
    throw new Error(await error.innerText());
  })]);
  expect(prepared.status()).toBe(201);
  expect(prepared.request().postDataJSON().model).toBe(id);
  const device = prepared.request().postDataJSON().device;
  expect(["wasm", "webgpu"]).toContain(device);
  if (expectedDevice) expect(device).toBe(expectedDevice);
  expect((await prepared.json()).max_output_tokens).toBe(128);

  const reply = page.getByRole("article", { name: "Assistant response" });
  const regeneration = page.getByRole("button", { name: "Regenerate response" });
  await expect(regeneration.or(error).first()).toBeVisible({ timeout: 395_000 });
  await expect(error).toHaveCount(0);
  await expect(reply.getByText(model.name, { exact: true })).toBeVisible();
  const text = reply.locator(".markdown-content");
  if (model.gpuOnly) await expect(text).toContainText(coder ? /2\s*\+\s*3/ : /\bhello\b/i);
  else await expect(text).not.toBeEmpty();
  await expect(page.getByLabel("Model and provider selection")).toContainText(device === "webgpu" ? "GPU" : "CPU");

  await page.reload();
  await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  await expect(picker).toContainText(model.name);
  await page.getByRole("button", { name: "Usage dashboard" }).click();
  await expect(page.getByRole("cell").filter({ has: page.getByText(model.name, { exact: true }) }).first()).toBeVisible();
});

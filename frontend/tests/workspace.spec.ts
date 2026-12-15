import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

async function register(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email", { exact: true }).fill(`relay-${crypto.randomUUID()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("a-strong-test-password");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: `How can I help, ${name}?` })).toBeVisible();
}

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

test("streams an Ollama response and keeps the conversation after reload", async ({ page }) => {
  const model = process.env.TEST_OLLAMA_MODEL;
  test.skip(!model, "Set TEST_OLLAMA_MODEL to a model installed on the running workspace’s Ollama server.");
  await register(page, "Avery");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: /Local models only/ }).check();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.getByRole("button", { name: "AI providers", exact: true }).click();
  await page.getByRole("button", { name: "Connect provider" }).first().click();
  await expect(page.getByLabel("Provider", { exact: true })).toHaveValue("ollama");
  await page.getByLabel("Model ID", { exact: true }).fill(model!);
  await page.getByLabel("Context window", { exact: true }).fill("4096");
  await page.getByLabel("Max output tokens", { exact: true }).fill("128");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Check connection" }).click();
  await expect(page.getByText(/Connection verified/)).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message Relay" }).fill("Say hello in one short sentence.");
  await page.getByRole("button", { name: "Send message" }).click();
  const reply = page.getByRole("article", { name: "Assistant response" });
  await expect(reply).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Regenerate response" })).toBeVisible({ timeout: 60_000 });
  await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  await page.reload();
  await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search conversations" });
  await search.getByRole("textbox", { name: "Search conversations" }).fill("one short sentence");
  await search.getByRole("button", { name: /Say hello/ }).click();
  await expect(search).not.toBeVisible();
  await page.getByRole("button", { name: "Usage dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Usage by model" })).toBeVisible();
  await expect(page.getByRole("cell", { name: new RegExp(model!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first()).toBeVisible();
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

test("runs Gemma in the browser without a configured provider", async ({ page }) => {
  test.skip(process.env.TEST_BROWSER_AI !== "1", "Set TEST_BROWSER_AI=1 to download and run the browser model.");
  test.setTimeout(660_000);
  const expectedDevice = process.env.TEST_BROWSER_AI_DEVICE;
  if (expectedDevice === "wasm") {
    await page.route("**/ort-wasm-simd-threaded.asyncify.*", (route) => route.abort());
  }
  await register(page, "Jordan");
  await page.getByRole("button", { name: "Use Browser AI" }).click();
  await page.getByRole("textbox", { name: "Message Relay" }).fill("Reply with just the word hello.");
  const error = page.locator(".form-error");
  const browserTurn = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/browser"), { timeout: 615_000 });
  await page.getByRole("button", { name: "Send message" }).click();
  const prepared = await Promise.race([browserTurn, error.waitFor({ timeout: 615_000 }).then(async () => {
    throw new Error(await error.innerText());
  })]);
  expect(prepared.status()).toBe(201);
  const device = prepared.request().postDataJSON().device;
  expect(["wasm", "webgpu"]).toContain(device);
  if (expectedDevice) expect(device).toBe(expectedDevice);
  expect((await prepared.json()).max_output_tokens).toBe(device === "webgpu" ? 1024 : 512);

  const reply = page.getByRole("article", { name: "Assistant response" });
  const regeneration = page.getByRole("button", { name: "Regenerate response" });
  await expect(regeneration.or(error).first()).toBeVisible({ timeout: 395_000 });
  await expect(error).toHaveCount(0);
  await expect(reply.getByText("Gemma 3 270M", { exact: true })).toBeVisible();
  await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  await expect(page.getByLabel("Model and provider selection")).toContainText(device === "webgpu" ? "GPU" : "CPU");

  await page.reload();
  await expect(reply.locator(".markdown-content")).not.toBeEmpty();
  await expect(page.getByLabel("Model and provider selection")).toContainText("Browser AI");
  await page.getByRole("button", { name: "Usage dashboard" }).click();
  await expect(page.getByRole("cell", { name: /Gemma 3 270M/ }).first()).toBeVisible();
});

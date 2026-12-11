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
  await page.getByRole("button", { name: "AI providers", exact: true }).click();
  await page.getByRole("button", { name: "Connect provider" }).first().click();
  await page.getByLabel("Provider", { exact: true }).selectOption("ollama");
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

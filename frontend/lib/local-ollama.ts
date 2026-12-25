import type { BrowserPrompt } from "./browser-ai";

const endpoint = "http://127.0.0.1:11434";

async function request(path: "/api/tags" | "/api/chat", signal: AbortSignal, body?: string) {
  const response = await fetch(endpoint + path, {
    method: body ? "POST" : "GET", body, signal, credentials: "omit", redirect: "error",
    headers: body ? { "Content-Type": "application/json" } : {}, cache: "no-store",
  });
  if (!response.ok) throw new Error("Ollama rejected the request. Check the model and connection.");
  return response;
}

export async function installedModels(signal: AbortSignal) {
  const response = await request("/api/tags", signal);
  const data: { models: { name: string; remote_model?: string; remote_host?: string }[] } = await response.json();
  const names = data.models.filter(({ name, remote_model, remote_host }) =>
    !remote_model && !remote_host && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,149}$/.test(name) && !/[-:]cloud$/i.test(name)
  ).map(({ name }) => name);
  return [...new Set(names)];
}

export async function generateLocally(model: string, prompts: BrowserPrompt[], limit: number,
                                      signal: AbortSignal, delta: (text: string) => void) {
  const response = await request("/api/chat", signal, JSON.stringify({
    model, messages: prompts, stream: true, options: { num_predict: limit, num_ctx: 4096 },
  }));
  if (!response.body) throw new Error("Ollama returned an empty response.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error("Ollama could not generate with this model.");
        if (event.message?.content) delta(event.message.content);
        if (event.done) {
          return {
            limited: event.done_reason === "length" || event.eval_count === limit,
            load_ms: Math.max(0, Math.round((event.load_duration || 0) / 1_000_000)),
          };
        }
      }
      if (done) throw new Error("Ollama disconnected before the reply finished.");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

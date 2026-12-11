import { api, ApiError, type Message, type StreamEvent, type Turn } from "./api";

export type BrowserPrompt = { role: "system" | "user" | "assistant"; content: string };
export type ModelRequest = { type: "load" } | { type: "generate"; prompts: BrowserPrompt[] };
export type ModelEvent =
  | { type: "progress"; percent: number }
  | { type: "delta"; text: string }
  | { type: "ready" | "done" }
  | { type: "error"; message: string };

type BrowserTurn = {
  generation_id: string;
  provider: string;
  model: string;
  system: string;
  messages: BrowserPrompt[];
  notice: string | null;
};
type BrowserStatus = "complete" | "stopped" | "interrupted";
type BrowserReply = { status: BrowserStatus; message: Message | null; notice?: string };

export function supportsBrowserAI() {
  return typeof Worker !== "undefined" && typeof WebAssembly !== "undefined"
    && typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function";
}

export class BrowserModel {
  private worker: Worker | null = null;
  private loaded = false;

  private request(
    data: ModelRequest, signal: AbortSignal, receive: (event: ModelEvent) => void,
  ): Promise<void> {
    signal.throwIfAborted();
    const worker = this.worker ??= new Worker(new URL("./browser-worker.ts", import.meta.url), { type: "module" });
    const success = data.type === "load" ? "ready" : "done";
    return new Promise((resolve, reject) => {
      const clean = () => {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onFailure);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown) => {
        clean();
        this.close();
        reject(error);
      };
      const onAbort = () => fail(signal.reason);
      const onFailure = () => fail(new Error("The browser model could not start. Try again or choose a connected model."));
      const onMessage = ({ data: event }: MessageEvent<ModelEvent>) => {
        if (event.type === success) {
          clean();
          resolve();
        } else if (event.type === "error") {
          fail(new Error(event.message));
        } else {
          receive(event);
        }
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onFailure);
      signal.addEventListener("abort", onAbort, { once: true });
      worker.postMessage(data);
    });
  }

  async load(signal: AbortSignal, progress: (percent: number) => void) {
    if (this.loaded) return;
    await this.request({ type: "load" }, signal, (event) => {
      if (event.type === "progress") progress(event.percent);
    });
    this.loaded = true;
  }

  async generate(prompts: BrowserPrompt[], signal: AbortSignal, delta: (text: string) => void) {
    await this.request({ type: "generate", prompts }, signal, (event) => {
      if (event.type === "delta") delta(event.text);
    });
  }

  close() {
    this.worker?.terminate();
    this.worker = null;
    this.loaded = false;
  }
}

export async function generateInBrowser(
  model: BrowserModel, threadId: string, payload: Turn, signal: AbortSignal, emit: (event: StreamEvent) => void,
) {
  signal.throwIfAborted();
  const path = `/conversations/${threadId}/browser`;
  const turn = await api<BrowserTurn>(path, "POST", payload);
  emit({ type: "start" });
  emit({ type: "route", provider: turn.provider, model: turn.model, fallback: false });
  if (turn.notice) emit({ type: "notice", message: turn.notice });

  let content = "";
  let status: BrowserStatus = "complete";
  let issue: string | undefined;
  try {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    const prompts: BrowserPrompt[] = turn.system
      ? [{ role: "system", content: turn.system }, ...turn.messages]
      : turn.messages;
    await model.generate(prompts, timed, (chunk) => {
      const text = chunk.replaceAll("\0", "");
      content += text;
      if (text) emit({ type: "delta", text });
    });
    if (!content.trim()) throw new Error("The browser model returned no visible text.");
  } catch (cause) {
    status = signal.aborted ? "stopped" : "interrupted";
    if (status === "interrupted") {
      issue = cause instanceof DOMException && cause.name === "TimeoutError"
        ? "The browser model reached the time limit."
        : cause instanceof Error ? cause.message : "The browser model could not finish the response.";
    }
  }

  const replyPath = `${path}/${turn.generation_id}`;
  const reply = { status, content };
  let finished: BrowserReply;
  try {
    finished = await api<BrowserReply>(replyPath, "PUT", reply);
  } catch (cause) {
    if (cause instanceof ApiError && cause.status < 500) throw cause;
    finished = await api<BrowserReply>(replyPath, "PUT", reply);
  }
  if (finished.notice) emit({ type: "notice", message: finished.notice });
  if (issue) emit({ type: "error", message: issue });
  if (finished.status === "stopped" && !finished.message) emit({ type: "notice", message: "Generation stopped." });
  emit({ type: "done", message: finished.message, status: finished.status });
}

import { api, ApiError, type Message, type StreamEvent, type Thread, type Turn } from "./api";
import { browserModels, type BrowserModelId } from "./browser-models";

export type BrowserPrompt = { role: "system" | "user" | "assistant"; content: string };
export type BrowserDevice = "wasm" | "webgpu";
export type ModelRequest =
  | { type: "load"; preferGpu: boolean; model: BrowserModelId }
  | { type: "generate"; prompts: BrowserPrompt[]; maxOutputTokens: number };
export type ModelEvent =
  | { type: "device"; device: BrowserDevice }
  | { type: "progress"; percent: number }
  | { type: "delta"; text: string }
  | { type: "ready" | "done" }
  | { type: "error"; message: string };

type BrowserTurn = {
  conversation?: Thread;
  generation_id: string;
  provider: string;
  model: string;
  system: string;
  messages: BrowserPrompt[];
  notice: string | null;
  max_output_tokens: number;
};
type BrowserStatus = "complete" | "stopped" | "interrupted";
type BrowserReply = { status: BrowserStatus; message: Message | null; notice?: string };

export function supportsBrowserAI() {
  return typeof Worker !== "undefined" && typeof WebAssembly !== "undefined"
    && typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function";
}

export class BrowserModel {
  private worker: Worker | null = null;
  private device: BrowserDevice | null = null;
  private preferGpu = true;

  constructor(readonly id: BrowserModelId) {}

  get ready() { return this.device !== null; }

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

  async load(signal: AbortSignal, progress: (percent: number) => void, fallback: () => void) {
    if (this.device) return this.device;
    const selected: { device: BrowserDevice } = { device: "wasm" };
    const receive = (event: ModelEvent) => {
      if (event.type === "progress") progress(event.percent);
      if (event.type === "device") selected.device = event.device;
    };
    try {
      await this.request({ type: "load", preferGpu: this.preferGpu, model: this.id }, signal, receive);
    } catch (cause) {
      signal.throwIfAborted();
      if (selected.device !== "webgpu" || browserModels[this.id].gpuOnly) throw cause;
      this.preferGpu = false;
      fallback();
      await this.request({ type: "load", preferGpu: false, model: this.id }, signal, receive);
    }
    this.device = selected.device;
    return this.device;
  }

  async generate(prompts: BrowserPrompt[], maxOutputTokens: number, signal: AbortSignal, delta: (text: string) => void) {
    const device = this.device;
    try {
      await this.request({ type: "generate", prompts, maxOutputTokens }, signal, (event) => {
        if (event.type === "delta") delta(event.text);
      });
    } catch (cause) {
      if (device === "webgpu" && !signal.aborted && !browserModels[this.id].gpuOnly) this.preferGpu = false;
      throw cause;
    }
  }

  close() {
    this.worker?.terminate();
    this.worker = null;
    this.device = null;
  }
}

export async function generateInBrowser(
  model: BrowserModel, device: BrowserDevice, threadId: string | null, projectId: string | null, payload: Turn, signal: AbortSignal,
  emit: (event: StreamEvent) => void,
) {
  signal.throwIfAborted();
  const path = threadId ? `/conversations/${threadId}/browser` : "/conversations/browser";
  const turn = await api<BrowserTurn>(path, "POST", {
    ...payload, device, model: model.id, ...(threadId ? {} : { project_id: projectId }),
  });
  const targetId = threadId ?? turn.conversation?.id;
  if (!targetId) throw new Error("Relay could not open the new conversation.");
  emit({ type: "start", conversation: turn.conversation });
  emit({ type: "route", provider: turn.provider, model: turn.model, fallback: false });
  if (turn.notice) emit({ type: "notice", message: turn.notice });

  let content = "";
  let status: BrowserStatus = "complete";
  let issue: string | undefined;
  try {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(device === "wasm" ? 300_000 : 180_000)]);
    const prompts: BrowserPrompt[] = turn.system
      ? [{ role: "system", content: turn.system }, ...turn.messages]
      : turn.messages;
    await model.generate(prompts, turn.max_output_tokens, timed, (chunk) => {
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

  const replyPath = `/conversations/${targetId}/browser/${turn.generation_id}`;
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

import { api, ApiError, type Message, type ReplyTiming, type StreamEvent, type Thread, type Turn } from "./api";
import { browserModels, type BrowserModelId } from "./browser-models";
import { generateLocally } from "./local-ollama";

export type BrowserPrompt = { role: "system" | "user" | "assistant"; content: string };
export type BrowserDevice = "wasm" | "webgpu";
export type ModelRequest =
  | { type: "load"; preferGpu: boolean; model: BrowserModelId }
  | { type: "generate"; prompts: BrowserPrompt[]; maxOutputTokens: number };
export type ModelEvent =
  | { type: "device"; device: BrowserDevice }
  | { type: "progress"; percent: number }
  | { type: "delta"; text: string }
  | { type: "ready" }
  | { type: "done"; reachedLimit: boolean }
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
export const continuePrompt = "Continue from where you left off. Add only new information.";

async function waitForPC(id: string, signal: AbortSignal) {
  for (;;) {
    const reply = await api<{ content: string; limited: boolean; load_ms: number } | null>(
      `/pc/jobs/${id}`, "GET", undefined, signal);
    if (reply) {
      if (!reply.content) throw new Error("Your PC could not generate an answer. Check Ollama on your PC.");
      return reply;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1200));
  }
}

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
  ): Promise<boolean> {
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
          resolve(event.type === "done" && event.reachedLimit);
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
      return await this.request({ type: "generate", prompts, maxOutputTokens }, signal, (event) => {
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
  model: BrowserModel | string, device: BrowserDevice | "ollama" | "pc", threadId: string | null, projectId: string | null,
  payload: Turn, loadMs: number, continuing: boolean, signal: AbortSignal, emit: (event: StreamEvent) => void,
) {
  signal.throwIfAborted();
  const preparing = performance.now();
  const path = threadId ? `/conversations/${threadId}/browser` : "/conversations/browser";
  const turn = await api<BrowserTurn>(path, "POST", {
    ...payload, device, model: typeof model === "string" ? model : model.id, ...(threadId ? {} : { project_id: projectId }),
  });
  const generating = performance.now();
  const timing: ReplyTiming = {
    load_ms: loadMs, prepare_ms: Math.round(generating - preparing), generate_ms: 0, limited: false,
  };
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
    const latest = prompts.at(-1);
    const previous = prompts.at(-2);
    const resume = continuing && latest?.role === "user" && previous?.role === "assistant";
    if (resume) {
      latest.content = "Write the next part only. Start with a new point or example. Do not repeat the opening or summarize.";
    } else if (payload.reply_length === "quick" && latest?.role === "user") {
      latest.content += "\n\nAnswer in one or two short sentences. Skip the introduction.";
    }
    // Hold only a matching opening while the model repeats the preceding answer.
    const opening = resume ? previous.content.trimStart() : "";
    let buffered = "";
    let checking = Boolean(opening);
    const append = (chunk: string) => {
      const text = chunk.replaceAll("\0", "");
      if (content.length + text.length > 40000) throw new Error("The reply exceeded the workspace limit.");
      content += text;
      if (text) emit({ type: "delta", text });
    };
    const receive = (chunk: string) => {
      if (!checking) return append(chunk);
      buffered += chunk;
      const candidate = buffered.trimStart();
      if (opening.startsWith(candidate)) return;
      checking = false;
      let shared = 0;
      while (shared < opening.length && opening[shared] === candidate[shared]) shared++;
      const repeated = opening.slice(0, shared).match(/^.*[.!?](?=\s|$)/s)?.[0];
      append(repeated ? candidate.slice(repeated.length).trimStart() : buffered);
    };
    if (device === "pc") {
      const result = await waitForPC(turn.generation_id, timed);
      receive(result.content);
      timing.limited = result.limited;
      timing.load_ms = result.load_ms;
    } else if (typeof model === "string") {
      const result = await generateLocally(model, prompts, turn.max_output_tokens, timed, receive);
      timing.limited = result.limited;
      timing.load_ms = result.load_ms;
    } else {
      timing.limited = await model.generate(prompts, turn.max_output_tokens, timed, receive);
    }
    if (checking && buffered.trim()) throw new Error("The model repeated its previous answer. Try a more specific follow-up.");
    if (!content.trim()) throw new Error("The model returned no visible text.");
  } catch (cause) {
    status = signal.aborted ? "stopped" : "interrupted";
    if (status === "interrupted") {
      issue = cause instanceof DOMException && cause.name === "TimeoutError"
        ? "The model reached the time limit."
        : cause instanceof Error ? cause.message : "The model could not finish the response.";
    }
  }

  timing.generate_ms = Math.max(0, Math.round(performance.now() - generating) - (typeof model === "string" ? timing.load_ms : 0));
  const replyPath = `/conversations/${targetId}/browser/${turn.generation_id}`;
  const reply = { status, content, timing };
  let finished: BrowserReply;
  try {
    finished = await api<BrowserReply>(replyPath, "PUT", reply);
  } catch (cause) {
    if (cause instanceof ApiError && cause.status < 500) throw cause;
    finished = await api<BrowserReply>(replyPath, "PUT", reply);
  }
  const limitNotice = timing.limited && finished.status === "complete" && finished.message
    ? "Reply limit reached. Select Continue for the next part." : "";
  const notice = [finished.notice, limitNotice].filter(Boolean).join(" ");
  if (notice) emit({ type: "notice", message: notice });
  if (issue) emit({ type: "error", message: issue });
  if (finished.status === "stopped" && !finished.message) emit({ type: "notice", message: "Generation stopped." });
  emit({ type: "done", message: finished.message, status: finished.status });
}

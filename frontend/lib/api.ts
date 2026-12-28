export type User = {
  id: string; name: string; email: string; memory_enabled: boolean; learn_memories: boolean;
  allow_fallback: boolean; auto_route: boolean; local_models_only: boolean;
};
export type Preferences = Omit<User, "id" | "email">;
export type ProjectInput = { name: string; description: string; instructions: string; preferred_model: string };
export type Project = ProjectInput & { id: string; created_at: string; updated_at: string };
export type Thread = {
  id: string; title: string; project_id: string | null; created_at: string; updated_at: string; parent_id?: string | null;
};
export type SearchResult = Thread & { snippet?: string | null };
export type Source = { label: string; filename: string; position: number; document_id: string };
export type Attachment = { id: string; filename: string };
export type ReplyTiming = { load_ms: number; prepare_ms: number; generate_ms: number; limited: boolean };
export type ReplyLength = "quick" | "standard" | "detailed";
export type Message = {
  id: string; role: "user" | "assistant"; content: string; provider?: string; model?: string;
  timing?: ReplyTiming | null;
  status: "complete" | "stopped" | "interrupted"; sources: Source[]; attachments: Attachment[]; created_at?: string;
};
export type ThreadDetail = { conversation: Thread; summary: string; generation_active: boolean; messages: Message[] };
export type ProviderKind = "openai" | "anthropic" | "gemini" | "ollama";
export type Model = { id: string; context_window: number; max_output: number; input_price: number | null; output_price: number | null };
export type ProviderInput = {
  name: string; kind: ProviderKind; api_key?: string; enabled: boolean; priority: number;
  requests_per_minute: number; models: Model[];
};
export type Provider = Omit<ProviderInput, "api_key"> & {
  id: string; has_key: boolean; availability: "available" | "unavailable" | "rate_limited" | "unchecked";
  last_checked_at: string | null; unavailable_until: string | null;
};
export type ProviderCheck = { ok: boolean; message: string; models: string[]; provider: Provider | null };
export type Category = "fact" | "instruction" | "preference" | "decision";
export type MemoryInput = { title: string; content: string; category: Category; project_id: string | null };
export type Memory = MemoryInput & { id: string; created_at: string; updated_at: string };
export type DocumentInfo = {
  id: string; filename: string; project_id: string | null; conversation_id: string | null;
  size_bytes: number; chunk_count: number; created_at: string;
};
export type DocumentDetail = DocumentInfo & { chunks: { position: number; body: string }[] };
export type Totals = {
  requests: number; input_tokens: number; output_tokens: number; estimated_cost: number | null;
  unpriced_requests: number; estimated_token_requests: number; latency_ms: number; fallbacks: number;
};
export type UsageEvent = {
  id: string; provider: string; model: string; status: string; latency_ms: number; input_tokens: number;
  output_tokens: number; tokens_estimated: boolean; estimated_cost: number | null; fallback: boolean; created_at: string;
};
export type Usage = { days: number; totals: Totals; models: (Totals & { provider: string; model: string })[]; events: UsageEvent[] };
export type Route = { provider: string; model: string; fallback: boolean };
export type Turn = {
  action: "send" | "edit" | "regenerate"; content?: string; message_id?: string; document_ids?: string[];
  reply_length?: ReplyLength;
};
export type Generate = Turn & {
  automatic: boolean; provider_id?: string; model?: string;
};
export type StreamEvent =
  | { type: "start"; conversation?: Thread }
  | ({ type: "route" } & Route)
  | { type: "delta"; text: string }
  | { type: "notice" | "error"; message: string }
  | { type: "done"; message: Message | null; status: string };

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function ensureOk(response: Response) {
  if (response.ok) return;
  const raw: unknown = await response.json().catch(() => null);
  const details = raw && typeof raw === "object" && "detail" in raw ? (raw as { detail?: unknown }).detail : undefined;
  const explanation = Array.isArray(details)
    ? details.map((item: { loc?: unknown[]; msg?: unknown }) => {
        const field = Array.isArray(item.loc) ? String(item.loc.at(-1) ?? "") : "";
        const msg = String(item.msg ?? "Invalid value.");
        return field && field !== "body" ? `${field.replaceAll("_", " ")}: ${msg}` : msg;
      }).join(" ")
    : typeof details === "string" ? details : undefined;
  throw new ApiError(response.status, explanation || `Request failed (${response.status}).`);
}

export async function api<T>(path: string, method = "GET", payload?: unknown, signal?: AbortSignal): Promise<T> {
  const form = payload instanceof FormData;
  const headers: Record<string, string> = { "X-Workspace-Request": "1" };
  if (payload !== undefined && !form) headers["Content-Type"] = "application/json";
  const response = await fetch(`/api${path}`, {
    method, headers, cache: "no-store", signal,
    body: payload === undefined ? undefined : form ? payload : JSON.stringify(payload),
  });
  await ensureOk(response);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export async function generate(threadId: string, payload: Generate, event: (value: StreamEvent) => void, signal?: AbortSignal) {
  const response = await fetch(`/api/conversations/${threadId}/generate`, {
    method: "POST", body: JSON.stringify(payload), cache: "no-store", signal,
    headers: { "Content-Type": "application/json", "X-Workspace-Request": "1" },
  });
  await ensureOk(response);
  if (!response.body) throw new Error("The response stream could not be opened.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const type = frame.match(/^event: (.+)$/m)?.[1];
        const data = frame.match(/^data: (.+)$/m)?.[1];
        if (type && data) {
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(data) as Record<string, unknown>; }
          catch { throw new Error("The response stream sent malformed data. Reload the conversation."); }
          event({ ...parsed, type } as StreamEvent);
          if (type === "done") ended = true;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!ended) throw new Error("The response stream disconnected. Any saved messages will appear when the conversation reloads.");
}

export function upload(file: File, projectId: string | null, conversationId?: string) {
  const data = new FormData();
  data.set("file", file);
  if (projectId) data.set("project_id", projectId);
  if (conversationId) data.set("conversation_id", conversationId);
  return api<DocumentInfo>("/documents", "POST", data);
}

export function displayDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(value));
}

export function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "An unexpected error occurred.";
}
